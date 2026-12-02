# Distributed Wagering Processor — Jungle Gaming Challenge

Serviço financeiro distribuído para processamento de transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) com foco em **correção financeira**, **concorrência multi-instância**, **idempotência persistente**, **ledger imutável** e **Transactional Outbox / Inbox**.

## Stack

- **Runtime / Package Manager / Test Runner:** Bun 1.x
- **Linguagem:** TypeScript (`strict: true`)
- **Framework:** NestJS 11
- **ORM:** MikroORM 6 (PostgreSQL + Migrations versionadas e reversíveis)
- **Banco de Dados:** PostgreSQL 16 (via Docker Compose)
- **Mensageria:** AWS SQS FIFO + DLQ via LocalStack (via Docker Compose)
- **Precisão Monetária:** `decimal.js` + `NUMERIC(19, 2)` (zero `number` para dinheiro)

---

## Como rodar localmente

### 1. Pré-requisitos
- [Bun 1.x](https://bun.sh)
- Docker + Docker Compose

### 2. Configuração e Infraestrutura
```bash
# Copiar variáveis de ambiente
cp .env.example .env

# Instalar dependências
bun install

# Subir PostgreSQL 16 (porta 5433) e LocalStack SQS (porta 4566)
# As filas wager-transactions.fifo e wager-transactions-dlq.fifo são criadas automaticamente
docker compose up -d

# Aplicar migrations versionadas
bun run migration:up
```

### 3. Executar a aplicação
```bash
# Modo desenvolvimento (hot reload)
bun run dev

# Modo normal
bun run start
```

---

## Comandos úteis

| Comando | O que faz |
| :--- | :--- |
| `bun run typecheck` | Verificação estrita de tipos TypeScript (`tsc --noEmit`) |
| `bun run test` | Executa toda a suíte (unitários + integração/concorrência real) |
| `bun run test:unit` | Executa apenas testes unitários do domínio puro (`src/domain/`) |
| `bun run test:integration` | Executa os 8 cenários de concorrência contra PostgreSQL e LocalStack reais |
| `bun run migration:up` | Aplica migrations pendentes no PostgreSQL |
| `bun run migration:down` | Reverte a última migration aplicada |
| `bun run migration:list` | Lista migrations já aplicadas |
| `bun run infra:up` / `infra:down` | Sobe ou derruba os containers Docker |

---

## Endpoints HTTP

### Health Checks & Métricas (abertos, sem autenticação)
- `GET /health/live` — liveness do processo
- `GET /health/ready` — readiness validando conectividade com PostgreSQL e SQS
- `GET /metrics` — métricas em JSON (transações por status, duplicatas, retries, DLQ, outbox lag, latência)

### Carteiras & Reconciliação
- `POST /wallets` — cria carteira (`playerId`, `initialBalance`); se saldo inicial `> 0`, grava transação `OPENING` + `CREDIT` no extrato + eventos na outbox na mesma transação SQL.
- `GET /wallets/:walletId` — consulta saldo e versão atual da carteira.
- `GET /wallets/:walletId/ledger?cursor=...&limit=50` — extrato imutável com paginação por cursor opaco (`base64url`).
- `POST /wallets/:walletId/reconciliation` — reconstrói o saldo a partir de `wallet_ledger_entries` e compara com `wallets.balance_amount` sem corrigir divergências silenciosamente.

### Transações de Apostas
- `POST /wagering/transactions` (header `Idempotency-Key` obrigatório) — processa `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`.
- `GET /wagering/transactions/:transactionId` — consulta por ID interno.
- `GET /providers/:providerId/wagering/transactions/:externalTransactionId` — consulta por ID do provedor.

---

## Documentação Complementar
- [ARCHITECTURE.md](ARCHITECTURE.md) — Decisões arquiteturais, trade-offs, concorrência, idempotência, Outbox/Inbox e autenticação.
