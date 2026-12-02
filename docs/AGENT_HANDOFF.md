# AGENT_HANDOFF.md — Guia de Continuidade e Didática para o Agente

> **Como usar em outro computador ou nova conversa:**
> *"Leia `AGENTS.md`, `docs/MEMORY.md` e `docs/AGENT_HANDOFF.md` e continue exatamente de onde paramos."*

---

## 1. Perfil do Desenvolvedor e Como Ensinar (REGRA OBRIGATÓRIA)
- O desenvolvedor é Júnior em TypeScript/Backend e vai **apresentar e defender o projeto ao vivo** para a Jungle Gaming (separando um horário no último dia só para treinar a apresentação com `/simular-banca`).
- **Ritmo e linguagem:** explique tudo em português simples, sem jargão solto, passo a passo e **1 bloco por vez**.
- **Modo Híbrido Acelerado com Compreensão Humana:** podemos acelerar a escrita das partes repetitivas construindo juntos, **mas mantendo a regra sagrada**:
  - Explicar em português fácil o que cada arquivo/bloco faz e o porquê de cada decisão;
  - Atualizar `docs/PRESENTATION.md` a cada bloco concluído;
  - Manter `docs/MEMORY.md` sincronizado;
  - Deixar o desenvolvedor rodar os comandos locais (`bun test`, `git`, `docker compose`) sempre que possível, explicando antes o que cada comando faz.
- **Regra dos apelidos das tabelas (SEMPRE usar ao citar):**
  - `wallets` *(carteira do jogador)*
  - `wager_transactions` *(pedido/recibo de aposta)*
  - `wallet_ledger_entries` *(extrato bancário imutável)*
  - `inbox_messages` *(portaria das mensagens SQS)*
  - `outbox_messages` *(caixa de saída de eventos)*

---

## 2. Estado Exato do Projeto e Fases
- **Fase 1 (Arquitetura, DER, Fluxo, Estados e Taxonomia de Erros):** ✅ Concluída (`docs/DIAGRAMS.md`).
- **Fase 2 (Infra Docker + Migration SQL manual):** ✅ Concluída (`docker-compose.yml` com PostgreSQL 16 na porta `5433` + LocalStack SQS FIFO/DLQ `maxReceiveCount=5` + `Migration20261130170000_InitialSchema.ts` validada com `up`/`down`/`up` e 5 ataques reais em `psql`).
- **Fase 3 (Domínio OOP Puro + Testes Unitários):** 🔄 Em andamento.
  - **Micro-etapa 3.1 (`Money`):** `src/domain/value-objects/money.ts` pronta e revisada; `test/unit/money.test.ts` em finalização.
  - **Micro-etapa 3.2:** `Wallet` *(carteira do jogador)* + `WalletLedgerEntry` *(extrato bancário imutável)* + testes unitários.
  - **Micro-etapa 3.3:** `WagerTransaction` *(pedido/recibo de aposta)* + regras de negócio (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) + testes unitários.
  - **Micro-etapa 3.4:** `InboxMessage` *(portaria SQS)* + `OutboxMessage` *(caixa de saída)* + `IntegrationEvent<T>` (abstrata + 4 subclasses) + JSON canônico (`payloadHash`).
- **Fase 4 (MikroORM + Use Cases + API HTTP + Reconciliação + AuthGuard no-op):** ⏳ Pendente.
- **Fase 5 (SQS FIFO Consumer + OutboxPublisher `FOR UPDATE SKIP LOCKED` + PendingReferenceWorker):** ⏳ Pendente.
- **Fase 6 (Observabilidade + 8 Testes Reais de Concorrência + `README.md` & `ARCHITECTURE.md` + `/simular-banca`):** ⏳ Pendente.

---

## 3. Decisões Arquiteturais Fixas (Simples e Defensáveis)
- **Dinheiro:** `Decimal` (`decimal.js`) + `NUMERIC(19, 2)` — zero `number`.
- **Concorrência:** `SELECT ... FOR UPDATE` por `wallet_id` + incremento de `version` somente quando o saldo muda (mais simples e direto de defender do que Optimistic Retry).
- **Autenticação:** `ProviderIdentityPort` + `AuthGuard` no-op documentado em `ARCHITECTURE.md` (Seção 2 do `SPEC.md`).
- **Banco local:** PostgreSQL Docker mapeado em **`localhost:5433`** (evita conflito com Postgres nativo do Windows em `5432`).

---

## 4. Regra sobre a Pasta `financeiro/Financeiro`
- Projeto sênior completo usado **apenas como referência pontual** (ex.: estrutura de testes de concorrência com 3 processos, JSON canônico, checklist de casos de borda).
- **NUNCA** copiar cegamente a arquitetura complexa dele (Kysely sem entidades ORM, `bigint`, Keycloak JWKS, 110 arquivos).
- **Protegida no `.gitignore`** (`financeiro/`) para nunca subir acidentalmente para o GitHub do candidato.
