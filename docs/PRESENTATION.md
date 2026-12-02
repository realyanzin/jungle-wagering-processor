# Guia de Apresentação & Defesa Técnica — Distributed Wagering Processor

> Este documento reúne, em linguagem clara e direta, **o que cada peça do sistema faz e por que foi desenhada assim**, para consulta rápida na apresentação ao vivo.

---

## 1. Mapa Mental: As 5 Gavetas (Tabelas) do Banco de Dados

Nosso serviço funciona como o **banco digital de um cassino online**. Provedores de jogos enviam pedidos (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`), e cada tabela tem um papel único:

| Tabela | Apelido em Português | O que guarda na prática | Trava principal |
| :--- | :--- | :--- | :--- |
| **`wallets`** | Carteira do jogador | Saldo atual do jogador em uma moeda (`BRL`, `USD`...) | 1 carteira por `(player_id, currency)` e saldo nunca `< 0` |
| **`wager_transactions`** | Pedido/recibo de aposta | Todo pedido recebido dos jogos (aprovado, recusado ou aguardando referência) | Não duplica pedidos (`idempotency_key`) nem estornos |
| **`wallet_ledger_entries`** | Extrato bancário imutável | Cada entrada (`CREDIT`) ou saída (`DEBIT`) real de dinheiro (`antes`, `valor`, `depois`) | **Imutável** (trigger proíbe `UPDATE`/`DELETE`) |
| **`inbox_messages`** | Portaria das mensagens SQS | Registro de cada `message_id` já recebido da fila SQS | Chave composta `(consumer_name, message_id)` impede processar a mesma mensagem 2x |
| **`outbox_messages`** | Caixa de saída de eventos | Eventos gravados na **mesma transação** do saldo para publicação assíncrona | Nunca perde evento mesmo se o servidor cair logo após o `COMMIT` |

---

## 2. Glossário Rápido de Tipos SQL (Para Defender na Banca)

- **`UUID`**: código único global (ex: `0192f291-...`). Em sistemas com vários servidores simultâneos, cada instância gera IDs sem colidir e sem depender de sequência numérica adivinhável.
- **`NUMERIC(19, 2)`**: decimal **exato** com 2 casas (centavos). Proibido usar `FLOAT`/`DOUBLE`/`number` para dinheiro devido a erro binário de ponto flutuante (`0.1 + 0.2 !== 0.3`).
- **`TIMESTAMPTZ`**: data e hora com fuso horário (armazenada em UTC no PostgreSQL), garantindo ordenação consistente entre servidores.
- **`CHAR(64)`**: texto de tamanho fixo (usado para o hash SHA-256 `payload_hash`, que sempre tem exatamente 64 caracteres).
- **`VARCHAR(N)`**: texto de tamanho variável até `N` caracteres (preferimos `VARCHAR(3)` em vez de `CHAR(3)` para moeda para evitar padding com espaços no PostgreSQL).
- **`version` (`INTEGER DEFAULT 1`)**: contador que sobe (`2, 3, 4...`) **somente quando o saldo da carteira muda**.
- **`currency ~ '^[A-Z]{3}$'`**: regex no banco aceitando apenas 3 letras maiúsculas (padrão ISO-4217: `BRL`, `USD`, `EUR`).

---

## 3. Decisões de Infraestrutura & Scaffold (Fase 2.1 — Concluída)

- **PostgreSQL 16 (Docker, porta `5433:5432`):** isolado na porta `5433` no host para não colidir com o Postgres nativo da máquina (`5432`), com `TZ=UTC` e healthcheck `pg_isready`.
- **LocalStack SQS FIFO (`wager-transactions.fifo` + `wager-transactions-dlq.fifo`):**
  - `FifoQueue: true` → permite ordenação por `MessageGroupId` (`walletId`).
  - `ContentBasedDeduplication: false` → não terceirizamos a idempotência ao broker (Restrição nº 3); a garantia real fica no PostgreSQL (`inbox_messages` + `wager_transactions`).
  - `RedrivePolicy` com `maxReceiveCount: 5` → após 5 falhas/expirações de visibilidade (`VisibilityTimeout: 30s`), o SQS encaminha a mensagem para a DLQ automaticamente.
  - Script `infra/localstack/init-sqs.sh` salvo estritamente em **LF** (protegido via `.gitattributes`) para não quebrar dentro do container Linux.
- **TypeScript (`tsconfig.json`):** `strict: true` + `experimentalDecorators` + `emitDecoratorMetadata` + **`useDefineForClassFields: false`** (essencial com `ES2022` para não sobrescrever propriedades decoradas do NestJS/MikroORM com `undefined`).
- **MikroORM (`mikro-orm.config.ts`):**
  - `allowGlobalContext: false` → obriga uso de `em.fork()` / `em.transactional()` por requisição, evitando vazamento de Identity Map sob concorrência.
  - `pool: { min: 2, max: 20 }` → suporta concorrência paralela (50 requests / 3 instâncias).
  - Migrations manuais: `transactional: true`, `allOrNothing: true`, `disableForeignKeys: false`, `safe: false` (permite `down()` reversível) e `snapshot: false` (sem conflito com DDL manual).

---

## 4. Detalhamento do Banco de Dados (Fase 2.2 — Em Andamento)

### 4.1 `wallets` *(carteira do jogador)* — ✅ Criada na Migration
- `uq_wallets_player_currency` → `UNIQUE (player_id, currency)`: no máximo 1 carteira por jogador em cada moeda.
- `ck_wallets_balance_non_negative` → `CHECK (balance_amount >= 0)`: impede saldo negativo direto no banco.
- `ck_wallets_version_positive` → `CHECK (version >= 1)`: versão nunca menor que 1.
- `ck_wallets_currency_iso` → `CHECK (currency ~ '^[A-Z]{3}$')`: valida moeda ISO-4217.

### 4.2 `wager_transactions` *(pedido/recibo de aposta)* — ✅ Criada na Migration
- **Travas contra duplicata (`UNIQUE`):**
  - `uq_wager_tx_provider_idempotency` → `UNIQUE (provider_id, idempotency_key)`: impede o mesmo provedor de gravar duas vezes a mesma chave de idempotência.
  - `uq_wager_tx_provider_external_id` → `UNIQUE (provider_id, external_transaction_id)`: impede o mesmo provedor de cadastrar o mesmo ID de transação duas vezes.
- **Fios ligando tabelas (`FOREIGN KEY`):**
  - `fk_wager_tx_wallet` → liga `wallet_id` em `wallets` *(carteira do jogador)*. Impede aposta para carteira inexistente.
  - `fk_wager_tx_reference` → liga `reference_transaction_id` na própria `wager_transactions` *(pedido/recibo de aposta)*. Conecta estornos (`REFUND`/`ROLLBACK`) à aposta original.
- **Travas de formato e regra de negócio (`CHECK`):**
  - `ck_wager_tx_kind` → aceita apenas `OPENING`, `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`.
  - `ck_wager_tx_status` → aceita apenas `PENDING`, `PENDING_REFERENCE`, `PROCESSED`, `REJECTED`, `FAILED`.
  - `ck_wager_tx_currency_iso` e `ck_wager_tx_resulting_currency_iso` → garantem formato ISO-4217 (`BRL`/`USD`), permitindo `NULL` no snapshot enquanto o pedido não finalizou.
  - `ck_wager_tx_amount_by_kind` → só `LOSS` aceita `amount = 0.00`; qualquer outra operação exige `amount > 0`.
  - `ck_wager_tx_reversal_requires_ref` → obriga `reference_external_transaction_id` preenchido sempre que `kind` for `REFUND` ou `ROLLBACK`.
  - `ck_wager_tx_reference_attempts_non_negative` → contador de tentativas nunca negativo (`>= 0`).
- **Ordem no `down()` (reversibilidade):**
  - Primeiro `DROP TABLE IF EXISTS wager_transactions;` e só depois `DROP TABLE IF EXISTS wallets;` (ordem inversa das chaves estrangeiras).

### 4.3 `wallet_ledger_entries` *(extrato bancário imutável)* — ✅ Criada na Migration
- **Unicidade e FKs:**
  - `uq_ledger_wallet_tx` → `UNIQUE (wallet_id, transaction_id)`: uma transação gera **no máximo 1 linha** no extrato daquela carteira.
  - `fk_ledger_wallet` → liga `wallet_id` em `wallets` *(carteira do jogador)*.
  - `fk_ledger_transaction` → liga `transaction_id` em `wager_transactions` *(pedido/recibo de aposta)*.
- **Travas de valor e prova real matemática (`CHECK`):**
  - `ck_ledger_direction` → aceita apenas `DEBIT` ou `CREDIT`.
  - `ck_ledger_amount_positive` → `amount > 0` (lançamento no extrato sempre move dinheiro real; `LOSS` e `REJECTED` não entram aqui).
  - `ck_ledger_balance_before_non_negative` / `ck_ledger_balance_after_non_negative` → saldos nunca negativos (`>= 0`).
  - `ck_ledger_currency_iso` → moeda ISO-4217 (`^[A-Z]{3}$`).
  - `ck_ledger_balance_math` → prova real matemática direto no PostgreSQL: se `CREDIT`, `balance_after = balance_before + amount`; se `DEBIT`, `balance_after = balance_before - amount`.
- **Imutabilidade estrutural no banco (Trigger):**
  - Função PL/pgSQL `prevent_wallet_ledger_mutation()` + trigger `trg_wallet_ledger_immutable` (`BEFORE UPDATE OR DELETE ON wallet_ledger_entries`).
  - Qualquer tentativa de `UPDATE` ou `DELETE` no extrato dispara `restrict_violation` imediatamente (Restrições nº 5 e nº 9 do `SPEC.md`).
  - Note que a tabela **nem possui `updated_at`**.
- **Ordem no `down()`:** primeiro `DROP TRIGGER`, depois `DROP FUNCTION`, depois `DROP TABLE wallet_ledger_entries` → `wager_transactions` → `wallets`.

### 4.4 `inbox_messages` *(portaria das mensagens SQS)* — ✅ Criada na Migration
- `pk_inbox_messages` → **`PRIMARY KEY (consumer_name, message_id)`**: chave primária composta que garante deduplicação atômica por consumidor no PostgreSQL. Se o SQS entregar a mesma mensagem duas vezes (*at-least-once*), o banco bloqueia a segunda inserção.
- `payload_hash` (`CHAR(64)`) guarda a impressão digital SHA-256 do corpo recebido para auditoria; `processed_at` nasce `NULL` e é preenchida antes do `COMMIT` na mesma transação financeira.

### 4.5 `outbox_messages` *(caixa de saída de eventos)* — ✅ Criada na Migration
- Gravada **na mesma transação SQL** da alteração de saldo (Restrição nº 4: nunca publicar evento antes do `COMMIT`).
- `payload` (`JSONB`) guarda o envelope versionado do `IntegrationEvent`; `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` permite polling imediato sem precisar de `COALESCE`.
- `ck_outbox_attempts_non_negative` → `CHECK (attempts >= 0)`: contador de tentativas nunca negativo.

### 4.6 Os 4 Índices de Integridade e Performance — ✅ Criados na Migration
1. **`uq_wager_tx_reversal_once` (Partial Unique Index)** em `wager_transactions` *(pedido/recibo de aposta)*: `UNIQUE (reference_transaction_id, kind) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL` — impede fisicamente no banco reverter a mesma transação duas vezes pelo mesmo tipo de operação.
2. **`idx_wager_tx_pending_ref` (Partial Index)** em `wager_transactions` *(pedido/recibo de aposta)*: `(next_reference_attempt_at, created_at) WHERE status = 'PENDING_REFERENCE'` — acelera o `PendingReferenceWorker` sem varrer transações já encerradas.
3. **`idx_ledger_wallet_cursor`** em `wallet_ledger_entries` *(extrato bancário imutável)*: `(wallet_id, created_at DESC, id DESC)` — garante paginação rápida e estável por cursor em `GET /wallets/:walletId/ledger`.
4. **`idx_outbox_pending_poll` (Partial Index)** em `outbox_messages` *(caixa de saída de eventos)*: `(next_attempt_at, occurred_at) WHERE published_at IS NULL` — permite múltiplos publishers concorrentes (`SELECT ... FOR UPDATE SKIP LOCKED`) sem *full table scan*.

### 4.7 Prova de Fogo no PostgreSQL (Ataques de QA Bloqueados) — ✅ Validado
Testamos 5 ataques diretos no banco (`psql`) dentro de uma transação com `ROLLBACK` — **todos foram barrados pelo PostgreSQL**:
1. Saldo negativo (`-10.00`) em `wallets` *(carteira do jogador)* → barrado por `ck_wallets_balance_non_negative`.
2. Matemática errada (`100 - 25 = 80`) em `wallet_ledger_entries` *(extrato bancário imutável)* → barrado por `ck_ledger_balance_math`.
3. `UPDATE` em `wallet_ledger_entries` *(extrato bancário imutável)* → barrado por `trg_wallet_ledger_immutable` (`restrict_violation`).
4. `DELETE` em `wallet_ledger_entries` *(extrato bancário imutável)* → barrado por `trg_wallet_ledger_immutable` (`restrict_violation`).
5. Dois `REFUND`s `PROCESSED` na mesma `BET` com `idempotency_key`s diferentes → barrado por `uq_wager_tx_reversal_once`.

---

## 5. Decisões Arquiteturais Chave (Resumo de Defesa)
- **Concorrência por `walletId`:** `SELECT ... FOR UPDATE` (Pessimistic Locking) + incremento de `version` somente quando o saldo muda (evita tempestade de retries em hot wallets e mantém carteiras diferentes em paralelo).
- **Dois `REFUND`s simultâneos:** defesa em 2 camadas — `FOR UPDATE` na `wallet_id` serializa as transações + **Partial Unique Index** no Postgres torna impossível gravar dois `REFUND`s `PROCESSED` para a mesma `BET`.
- **Reprocessamento de `PENDING_REFERENCE`:** máximo 5 tentativas com backoff exponencial (`2s → 4s → 8s → 16s → 32s`, configurável via env) → expira para `REJECTED` (`REFERENCE_NOT_FOUND_EXPIRED`).
- **Autenticação:** `ProviderIdentityPort` + `AuthGuard` no-op documentado (decisão explícita de timebox autorizada na Seção 2 do `SPEC.md`).

---

## 6. Padrões OOP da Camada de Domínio (Fase 3)

- **Domínio Puro (Clean Architecture / DDD):** nenhum arquivo em `src/domain/` importa NestJS ou MikroORM — só TypeScript puro + `decimal.js`. Isso permite testar todas as regras financeiras em milissegundos e trocar de ORM/framework sem tocar nas regras de negócio.
- **Always-Valid Domain Model (`private constructor` + Static Factories):**
  - Trancamos o `constructor` com `private`/`protected` para impedir a criação de objetos em estado inválido (`new Money(...)` solto é proibido).
  - Toda criação passa por factories estáticas (`Money.from`, `Wallet.open`, `WagerTransaction.create`) que validam as invariantes antes de instanciar.
  - A reconstrução vinda do banco usa `rehydrate(...)`, que **não revalida regras de transição**, apenas restaura estado já persistido (Seção 6.0 do `SPEC.md`).
- **Value Object Imutável (`Money`):** ✅ Concluída + testada (`src/domain/value-objects/money.ts`)
  - Usa `Decimal` (`decimal.js`) + `currency` ISO-4217, nunca `number`.
  - Toda operação (`add`, `subtract`, `negate`) retorna uma **nova instância** sem mutar a anterior.
  - `toJSON()` sempre serializa `amount` como string fixa de 2 casas (`toFixed(2)`).
  - **Cuidado real com `decimal.js`:** `new Decimal(0).isPositive()` retorna `true` na lib, então usamos `this.value.greaterThan(0)` para `isPositive()` estritamente positivo.
- **Aggregate Root `Wallet` *(carteira do jogador)* + `WalletLedgerEntry` *(extrato bancário imutável)*:** ✅ Concluídas + testadas (`src/domain/entities/wallet.ts` e `wallet-ledger-entry.ts`)
  - **`Wallet.open(...)`** nasce com `version = 1` e valida saldo inicial `>= 0`.
  - **`wallet.debit(...)` e `wallet.credit(...)`** fazem tudo atomicamente em memória: validam moeda, impedem saldo negativo (`InsufficientBalanceError`), atualizam `_balance`, sobem `_version` (`+1`) e **já devolvem o `WalletLedgerEntry` correspondente**. Assim é impossível alterar o saldo sem gerar linha no extrato!
  - **`WalletLedgerEntry`** tem todos os campos `readonly` (zero setters — imutabilidade estrutural) e valida a prova real matemática (`isBalanced()`) na factory `create(...)`.
  - **`rehydrate(...)`** reconstrói estado vindo do PostgreSQL sem revalidar transições (Seção 6.0 do `SPEC.md`).

---

## 7. Mapa Completo de Arquivos (O que cada arquivo faz e sua responsabilidade)

| Arquivo | Responsabilidade exata |
| :--- | :--- |
| `docker-compose.yml` | Sobe o PostgreSQL 16 (porta `5433:5432`, `TZ=UTC`, healthcheck) e o LocalStack (SQS na porta `4566`). |
| `infra/localstack/init-sqs.sh` | Script Linux (LF) rodado automaticamente no boot do LocalStack que cria `wager-transactions-dlq.fifo` e `wager-transactions.fifo` com `RedrivePolicy` (`maxReceiveCount=5`). |
| `.env` / `.env.example` | Variáveis de ambiente (URL do banco na porta `5433`, endpoints SQS e parâmetros de backoff/polling). `.env` fica fora do Git. |
| `package.json` | Dependências obrigatórias (NestJS, MikroORM, `decimal.js`, `@aws-sdk/client-sqs`) e scripts (`typecheck`, `test`, `migration:up/down/list`). |
| `tsconfig.json` | TypeScript em modo `strict`, decorators habilitados e `useDefineForClassFields: false` (obrigatório para NestJS/MikroORM em `ES2022`). |
| `mikro-orm.config.ts` | Configuração do pool (`min: 2, max: 20`), `allowGlobalContext: false` (evita vazamento do Identity Map) e migrations SQL transacionais manuais. |
| `src/infrastructure/database/migrations/Migration20261130170000_InitialSchema.ts` | Cria as 5 tabelas (`wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages`, `outbox_messages`), constraints, 4 índices e a trigger de imutabilidade do extrato + `down()` reversível. |
| `src/domain/value-objects/money.ts` | Value Object imutável de dinheiro usando `Decimal` (`decimal.js`); valida ISO-4217 e até 2 casas decimais; bloqueia mistura de moedas (`CurrencyMismatchError`). |
| `src/domain/entities/wallet-ledger-entry.ts` | Entidade imutável (só `readonly`, zero setters) de cada lançamento do extrato bancário; valida a prova real `isBalanced()` (`balanceBefore ± amount === balanceAfter`). |
| `src/domain/entities/wallet.ts` | Aggregate Root da carteira do jogador; `open()` começa em `version = 1`; `debit()` e `credit()` atualizam saldo, sobem `version` e devolvem o `WalletLedgerEntry` na mesma chamada. |
| `test/unit/money.test.ts` | 4 testes unitários de `Money` (precisão `0.10+0.20`, imutabilidade, entradas inválidas e conflito de moeda). |
| `test/unit/wallet.test.ts` | 5 testes unitários de `Wallet` + `WalletLedgerEntry` (abertura, débito/crédito, saldo insuficiente, conflito de moeda e aritmética quebrada). |

---

## 8. Diário de Incidentes Reais Resolvidos (Ótimo para Contar na Entrevista!)
1. **Conflito silencioso na porta `5432` (Windows):** Postgres nativo da máquina escutava em `0.0.0.0:5432` enquanto Docker escutava em `:::5432`. Isolamos o container em `5433:5432`.
2. **MikroORM v6 sem entidades na Fase 2:** habilitamos `discovery: { warnWhenNoEntities: false }` para rodar migrations SQL manuais antes da Fase 4.
3. **`ECONNREFUSED 127.0.0.1:5433`:** container parado após reinício; diagnosticado pelo código de erro e resolvido com `docker compose up -d`.
4. **`bun test` varrendo subpasta de referência (`financeiro/`):** `bun test` sem filtro executou testes de integração de outra pasta (que exigiam usuário `wagering_owner`); resolvido travando o script `"test": "bun test test"` no `package.json`.
