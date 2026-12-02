# MEMORY.md — Estado do Projeto (Jungle Gaming Challenge)

## Fase Atual
- [x] **Fase 1:** Arquitetura, Fluxogramas, DER e Taxonomia de Erros (`docs/DIAGRAMS.md`)
- [x] **Fase 2:** Docker Compose (PostgreSQL porta 5433 + LocalStack SQS FIFO) + Migration SQL manual (`Migration20261130170000_InitialSchema`) auditada com ataques reais no Postgres
- [ ] **Fase 3:** Domínio OOP puro *(em andamento — 3.1 `Money` ✅, 3.2 `Wallet` + `WalletLedgerEntry` ✅; próximas: 3.3 `WagerTransaction`, 3.4 `Inbox`/`Outbox`/`IntegrationEvent`)* + testes unitários
- [ ] **Fase 4:** MikroORM + Use Cases + API HTTP + Reconciliação + Auth no-op
- [ ] **Fase 5:** SQS FIFO Consumer (Inbox) + Outbox Publisher concorrente + Worker `PENDING_REFERENCE`
- [ ] **Fase 6:** Observabilidade + 8 Testes de Concorrência Real + `README.md` & `ARCHITECTURE.md`

## Decisões Arquiteturais Já Fechadas
- **Autenticação:** Optamos por não implementar IdP para proteger o timebox (vale 0 pontos); deixaremos `ProviderIdentityPort` + `AuthGuard` no-op explícito e documentado em `ARCHITECTURE.md`.
- **ORM:** MikroORM (Unit of Work + `em.transactional()` + `LockMode`).
- **Escopo de Moeda:** Multi-moeda no modelo e nos testes de conflito; operações padrão em `BRL`.
- **Concorrência na Wallet:** Pessimistic Locking (`SELECT ... FOR UPDATE`) por `wallet_id` + incremento de `version` somente quando o saldo muda.
- **Idempotência:** Escopo por provedor `UNIQUE (provider_id, idempotency_key)` + `payload_hash` SHA-256 canônico; snapshot de replay em `resulting_balance_amount` + `resulting_balance_currency`. (Atenção Fase 4: re-checar idempotência após adquirir `FOR UPDATE` na wallet para absorver 50 requests simultâneos sem erro de unique violation).
- **Reversões:** Partial Unique Index `(reference_transaction_id, kind) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL`.
- **PENDING_REFERENCE:** Máximo de 5 tentativas com backoff exponencial (`2s -> 4s -> 8s -> 16s -> 32s`, configurável via env para ms em testes) -> `REJECTED` (`REFERENCE_NOT_FOUND_EXPIRED`).
- **HTTP & SQS:** Negócio terminal = `422` (`ACK`), `PENDING_REFERENCE` = `202` (`ACK`), Payload inválido = `400` (`DLQ`), Wallet inexistente = `404` (`DLQ`), Conflito = `409` (`DLQ`), Infra transitória = `503` (`RETRY`).

## Checklist Anti-Eliminação (Revisar em toda PR/Commit)
- [ ] Zero `number` para dinheiro
- [x] Constraints de unicidade, imutabilidade e saldo >= 0 no PostgreSQL (validado com ataques reais em `psql`)
- [ ] Idempotência persistente (`Idempotency-Key` + `payloadHash` canônico)
- [ ] Inbox + Wallet + Ledger + Outbox na mesma transação SQL
- [ ] `wallet.balance == saldo reconstruído pelo ledger` em todos os testes