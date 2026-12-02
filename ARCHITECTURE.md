# ARCHITECTURE.md — Distributed Wagering Processor

Este documento registra as decisões de arquitetura, garantias financeiras, trade-offs e limitações conhecidas do **Distributed Wagering Processor**.

---

## 1. Princípio Central e Separação em Camadas

O **PostgreSQL é a fonte final da verdade** para todas as invariantes financeiras. Recursos do broker (SQS FIFO, `MessageGroupId`) atuam apenas como otimização — nunca como única garantia de consistência.

O código segue separação estrita em camadas:
- **`src/domain/`** — Domínio OOP puro (Zero NestJS, Zero MikroORM, Zero I/O). Construtores `private`/`protected` + factories estáticas (`from`, `open`, `create`, `rehydrate`).
- **`src/application/`** — Use Cases (`CreateWallet`, `ProcessWagerTransaction`, `ReconcileWallet`, `WalletQueries`) e erros de aplicação.
- **`src/infrastructure/`** — Entidades MikroORM separadas do domínio, migrations SQL manuais, workers assíncronos (`SqsWagerConsumerWorker`, `OutboxPublisherWorker`, `PendingReferenceWorker`), `ProviderAuthGuard` no-op, `JsonLogger` e `MetricsService`.
- **`src/interface/http/`** — Controllers NestJS e `DomainHttpExceptionFilter`.

---

## 2. Escolha do ORM (MikroORM) e Mapeamento de `Money`

- **Por que MikroORM 6:** fornece `EntityManager.fork()` + `em.transactional()` explícitos, suporte nativo a `LockMode.PESSIMISTIC_WRITE` (`SELECT ... FOR UPDATE`) e migrations SQL transacionais (`transactional: true`, `allOrNothing: true`).
- **`allowGlobalContext: false`:** impede uso acidental do `EntityManager` global, garantindo isolamento total do Identity Map entre requisições concorrentes.
- **Mapeamento de `Money`:** no PostgreSQL, armazenamos valor em `NUMERIC(19, 2)` e moeda em `VARCHAR(3)` (evitando padding com espaços de `CHAR(3)`). O driver `pg` retorna `NUMERIC` como `string`, que é convertida diretamente em `Money.from({ amount, currency })` usando `decimal.js` — **não existe `number` para dinheiro em nenhuma camada**.

---

## 3. Garantias no Schema do PostgreSQL (Defesa em Profundidade)

Todas as invariantes críticas são aplicadas no próprio schema ([Migration20261130170000_InitialSchema.ts](src/infrastructure/database/migrations/Migration20261130170000_InitialSchema.ts)):
- **Unicidade:** `UNIQUE (player_id, currency)` em `wallets`; `UNIQUE (provider_id, idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` em `wager_transactions`; `UNIQUE (wallet_id, transaction_id)` em `wallet_ledger_entries`; PK composta `(consumer_name, message_id)` em `inbox_messages`.
- **Reversão única por tipo:** Partial Unique Index `uq_wager_tx_reversal_once` em `(reference_transaction_id, kind) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL`.
- **Saldo não-negativo e aritmética:** `CHECK (balance_amount >= 0)` em `wallets` e `ck_ledger_balance_math` em `wallet_ledger_entries` validando `balance_before ± amount = balance_after`.
- **Imutabilidade do ledger:** trigger `BEFORE UPDATE OR DELETE` (`prevent_wallet_ledger_mutation()`) lançando `restrict_violation` em qualquer tentativa de alteração ou exclusão.

---

## 4. Estratégia de Concorrência (`walletId`)

- **Escolha:** **Pessimistic Locking (`SELECT ... FOR UPDATE`)** exclusivamente sobre a linha da `walletId` (`LockMode.PESSIMISTIC_WRITE`), combinado com incremento de `wallets.version` somente quando o saldo muda.
- **Justificativa e trade-off:** em *hot wallets* (muitas apostas simultâneas do mesmo jogador), Optimistic Locking gera tempestade de retries e contenção de CPU. O `FOR UPDATE` por linha serializa apenas operações da **mesma carteira**, mantendo carteiras distintas 100% em paralelo e funcionando de forma idêntica com **3 ou mais instâncias**.
- **Idempotência pós-lock:** dentro da transação, a checagem de `(provider_id, idempotency_key)` ocorre **após** adquirir o `FOR UPDATE` na wallet — garantindo que 50 requisições simultâneas com a mesma chave resultem em 1 processamento + 49 replays limpos (`idempotentReplay: true`) sem erros `23505`.

---

## 5. Idempotência e `payloadHash` Canônico

- Header `Idempotency-Key` é obrigatório na API HTTP (escopo isolado por `provider_id`).
- `payloadHash` é o **SHA-256 (64 chars hex)** de um **JSON canônico** (`src/domain/services/payload-hash.ts`: chaves ordenadas recursivamente, `undefined` omitido, sem espaços) contendo apenas os campos de negócio (excluindo headers e metadados de transporte).
- Mesma chave + mesmo hash → retorna o resultado original gravado em `resulting_balance_amount`/`resulting_balance_currency` com `idempotentReplay: true`.
- Mesma chave + hash divergente → `409 Conflict` (`IDEMPOTENCY_CONFLICT`).

---

## 6. Transactional Outbox, Inbox e Referências Fora de Ordem

- **Atomicidade:** `inbox_messages` (quando SQS), atualização de `wallets`, `wager_transactions`, `wallet_ledger_entries` (quando afeta saldo) e `outbox_messages` acontecem na **mesma transação SQL**.
- **SQS Consumer (`SqsWagerConsumerWorker`):** reutiliza o mesmo `ProcessWagerTransactionUseCase`, faz `ACK` (`DeleteMessage`) **somente após o `COMMIT`**, encaminha erros permanentes (*poison pills*) para `wager-transactions-dlq.fifo`, mantém transitórios para retry e devolve visibilidade em `SIGTERM`.
- **Outbox Publisher (`OutboxPublisherWorker`):** múltiplos publishers concorrentes consultam `outbox_messages` com `SELECT ... FOR UPDATE SKIP LOCKED` sobre o índice parcial `WHERE published_at IS NULL`, com backoff exponencial em falhas.
- **Referências fora de ordem (`PendingReferenceWorker`):** transações com referência ausente nascem em `PENDING_REFERENCE` (`202 Accepted`) e são reprocessadas com backoff exponencial (padrão 5 tentativas: `2s → 4s → 8s → 16s → 32s`, configurável via env). Ao atingir o limite, transicionam para `REJECTED` (`REFERENCE_NOT_FOUND_EXPIRED`) + evento `WagerTransactionRejected` na outbox.

---

## 7. Autenticação (Decisão de Timebox — Seção 2 do `SPEC.md`)

Conforme autorizado na Seção 2 do `SPEC.md`, optamos por **não** subir um Identity Provider (Keycloak/Zitadel) neste timebox para priorizar correção financeira, concorrência e cobertura de testes reais.
- **Ponto de extensão explícito:** `ProviderIdentityPort` + `NoopProviderIdentityAdapter` + `ProviderAuthGuard` em `src/infrastructure/auth/provider-auth.guard.ts`.
- **Desenho alvo em produção:** cada provedor autenticaria via OAuth2 `client_credentials` (JWT RS256 validado via JWKS no `ProviderIdentityPort`), vinculando a claim `provider_id` do token ao `providerId` do payload, mantendo `/health/live`, `/health/ready` e `/metrics` abertos.

---

## 8. Taxonomia de Erros HTTP & Limitações Conhecidas

- `200 OK` / `201 Created`: operação processada ou wallet criada.
- `202 Accepted`: `PENDING_REFERENCE` (aceita, aguardando referência).
- `400 Bad Request`: payload inválido (`INVALID_PAYLOAD`).
- `404 Not Found`: recurso inexistente (`WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND`).
- `409 Conflict`: wallet duplicada ou `IDEMPOTENCY_CONFLICT`.
- `422 Unprocessable Entity`: rejeição terminal de negócio (`INSUFFICIENT_BALANCE`, `REVERSAL_INSUFFICIENT_BALANCE`, `CURRENCY_MISMATCH`, `INVALID_REFERENCE`, `REFERENCE_ALREADY_REVERSED`, `REFERENCE_NOT_FOUND_EXPIRED`).
- `503 Service Unavailable`: falha transitória de banco/infraestrutura.

**Limitações conhecidas:** métricas são agregadas em memória por instância (em produção, exportaríamos via Prometheus scrape + OpenTelemetry); reconciliação lê todas as entradas da carteira em memória (em carteiras com milhões de entradas, usaríamos agregação `SUM` em SQL + checkpoints periódicos).
