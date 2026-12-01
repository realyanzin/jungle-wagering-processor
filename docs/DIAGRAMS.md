# Arquitetura & Modelagem — Distributed Wagering Processor

## 1. DER — Diagrama Entidade-Relacionamento (PostgreSQL)

```mermaid
erDiagram
    wallets ||--o{ wager_transactions : "has"
    wallets ||--o{ wallet_ledger_entries : "records"
    wager_transactions ||--o| wallet_ledger_entries : "produces (0..1)"
    wager_transactions |o--o{ wager_transactions : "references (self-FK)"

    wallets {
        uuid id PK
        uuid player_id "NOT NULL"
        varchar_3 currency "NOT NULL (ISO-4217)"
        numeric_19_2 balance_amount "NOT NULL, >= 0"
        integer version "NOT NULL, DEFAULT 1, >= 1"
        timestamptz created_at "NOT NULL"
        timestamptz updated_at "NOT NULL"
    }

    wager_transactions {
        uuid id PK
        varchar_64 provider_id "NOT NULL"
        varchar_128 external_transaction_id "NOT NULL"
        varchar_255 idempotency_key "NOT NULL"
        char_64 payload_hash "NOT NULL (SHA-256)"
        uuid wallet_id FK "NOT NULL -> wallets.id"
        uuid player_id "NOT NULL"
        varchar_128 round_id "NOT NULL"
        varchar_128 game_id "NOT NULL"
        varchar_16 kind "NOT NULL (OPENING|BET|WIN|LOSS|REFUND|ROLLBACK)"
        numeric_19_2 amount "NOT NULL (> 0, ou >= 0 se kind = LOSS)"
        varchar_3 currency "NOT NULL"
        varchar_24 status "NOT NULL (PENDING|PENDING_REFERENCE|PROCESSED|REJECTED|FAILED)"
        varchar_128 reference_external_transaction_id "NULL"
        uuid reference_transaction_id FK "NULL -> wager_transactions.id"
        varchar_64 failure_code "NULL"
        numeric_19_2 resulting_balance_amount "NULL (snapshot p/ replay)"
        varchar_3 resulting_balance_currency "NULL (moeda do snapshot)"
        integer reference_attempts "NOT NULL, DEFAULT 0"
        timestamptz next_reference_attempt_at "NULL"
        timestamptz created_at "NOT NULL"
        timestamptz processed_at "NULL"
    }

    wallet_ledger_entries {
        uuid id PK
        uuid wallet_id FK "NOT NULL -> wallets.id"
        uuid transaction_id FK "NOT NULL -> wager_transactions.id"
        varchar_10 direction "NOT NULL (DEBIT|CREDIT)"
        numeric_19_2 amount "NOT NULL, > 0"
        varchar_3 currency "NOT NULL"
        numeric_19_2 balance_before "NOT NULL, >= 0"
        numeric_19_2 balance_after "NOT NULL, >= 0"
        timestamptz created_at "NOT NULL"
    }

    inbox_messages {
        varchar_100 consumer_name PK "NOT NULL"
        varchar_128 message_id PK "NOT NULL"
        char_64 payload_hash "NOT NULL"
        timestamptz received_at "NOT NULL"
        timestamptz processed_at "NULL"
    }

    outbox_messages {
        uuid id PK
        uuid aggregate_id "NOT NULL"
        varchar_100 event_type "NOT NULL"
        jsonb payload "NOT NULL"
        timestamptz occurred_at "NOT NULL"
        integer attempts "NOT NULL, DEFAULT 0"
        timestamptz next_attempt_at "NOT NULL, DEFAULT NOW()"
        timestamptz published_at "NULL"
    }
```
## 2. Constraints, Índices e Triggers (PostgreSQL) 
   wallets: UNIQUE (player_id, currency), CHECK (balance_amount >= 0), CHECK (version >= 1), CHECK (currency ~ '^[A-Z]{3}$').

- wager_transactions:

- UNIQUE (provider_id, idempotency_key) — isola a idempotência por provedor.

- UNIQUE (provider_id, external_transaction_id) — impede duplicar o mesmo evento do provedor.

- CHECK ((kind = 'LOSS' AND amount >= 0) OR (kind <> 'LOSS' AND amount > 0)) — a regra do kind que acabamos de ver.

- CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL) — obriga referência em estornos.

- Partial Unique Index em (reference_transaction_id, kind) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL — impede reverter a mesma transação duas vezes.

- Partial Index em (next_reference_attempt_at, created_at) WHERE status = 'PENDING_REFERENCE' — acelera o worker de referências fora de ordem.

- wallet_ledger_entries:

- UNIQUE (wallet_id, transaction_id).

- CHECK de aritmética: se DEBIT, balance_before - amount = balance_after; se CREDIT, balance_before + amount = balance_after.

- Trigger BEFORE UPDATE OR DELETE bloqueando qualquer edição ou exclusão (imutabilidade).

- Índice (wallet_id, created_at DESC, id DESC) para paginação por cursor.

- inbox_messages: PK composta (consumer_name, message_id).

- outbox_messages: Partial Index (next_attempt_at, occurred_at) WHERE published_at IS NULL para múltiplos publishers rodarem SELECT ... FOR UPDATE SKIP LOCKED sem travar o banco.

## 3. Decisões Arquiteturais

- Concorrência na wallet: vamos usar o Pessimistic Locking (SELECT ... FOR UPDATE) por wallet_id + incremento de version, porque trava só aquela carteira durante a transação, evita tempestade de retries em hot wallets e deixa outras carteiras em paralelo.

- Dois REFUNDs simultâneos com chaves diferentes:  São 2 barreiras — primeiro o FOR UPDATE na wallet_id coloca um na fila atrás do outro; 

- segundo o Partial Unique Index no PostgreSQL torna fisicamente impossível gravar dois REFUNDs PROCESSED para a mesma BET.

## 4. Fluxo End-to-End

```mermaid
flowchart TD
    HTTP["HTTP POST /wagering/transactions"] --> UC["Use Case: ProcessWagerTransaction"]
    SQS["SQS Consumer (wager-transactions.fifo)"] --> UC

    subgraph TX ["Transacao SQL Unica (BEGIN ... COMMIT)"]
        UC --> INBOX{"Veio do SQS?"}
        INBOX -- Sim --> INS_INBOX["INSERT inbox_messages (consumer_name, message_id)"]
        INS_INBOX -- Duplicada --> RET_DUP["Ignora e retorna sem reprocessar"]
        INS_INBOX -- Nova --> IDEMP
        INBOX -- Nao --> IDEMP

        IDEMP{"Existe (provider_id, idempotency_key)?"}
        IDEMP -- "Sim (mesmo payload_hash)" --> REPLAY["Retorna snapshot original (idempotentReplay: true)"]
        IDEMP -- "Sim (payload_hash diferente)" --> CONF["Erro 409: IDEMPOTENCY_CONFLICT"]
        IDEMP -- Nao --> LOCK["SELECT ... FOR UPDATE em wallets (por wallet_id)"]

        LOCK --> REF{"Exige referencia (REFUND/ROLLBACK) e ela nao existe?"}
        REF -- Sim --> SAVE_PEND["Salva wager_transactions (PENDING_REFERENCE) + Outbox"]
        REF -- Nao --> RULES{"Regras de negocio validas?"}

        RULES -- Nao --> SAVE_REJ["Salva wager_transactions (REJECTED + failureCode + snapshot) + Outbox"]
        RULES -- Sim --> APPLY["Atualiza wallets (saldo + version) + INSERT wallet_ledger_entries (exceto LOSS) + Salva PROCESSED + Outbox"]

        SAVE_PEND --> COMMIT["COMMIT"]
        SAVE_REJ --> COMMIT
        APPLY --> COMMIT
    end

    COMMIT --> ACK["SQS ACK (somente apos COMMIT)"]
    COMMIT -. "Assincrono" .-> OUTBOX_W["OutboxPublisher Worker (FOR UPDATE SKIP LOCKED)"]
    COMMIT -. "Assincrono" .-> REF_W["PendingReferenceWorker (Backoff Exponencial)"]
```

---

## 5. Máquina de Estados — `WagerTransaction`

```mermaid
stateDiagram-v2
    [*] --> PENDING : Transacao recebida

    PENDING --> PROCESSED : Regra valida e aplicada
    PENDING --> REJECTED : Violacao de regra de negocio
    PENDING --> PENDING_REFERENCE : Referencia ausente (fora de ordem)
    PENDING --> FAILED : Erro permanente de infra/contrato

    PENDING_REFERENCE --> PROCESSED : Worker encontrou referencia valida
    PENDING_REFERENCE --> REJECTED : Referencia invalida ou limite de tentativas esgotado
    PENDING_REFERENCE --> FAILED : Erro permanente no reprocessamento

    PROCESSED --> [*]
    REJECTED --> [*]
    FAILED --> [*]
```

* **Política de Reprocessamento (`PENDING_REFERENCE`):** Máximo de **5 tentativas** com **backoff exponencial** (`2s -> 4s -> 8s -> 16s -> 32s`, janela total de ~62s em produção; configurável via variável de ambiente para milissegundos em testes).
* **Justificativa:** Absorve entregas fora de ordem de rede/SQS sem deixar transações presas indefinidamente; ao atingir o limite, transiciona para `REJECTED` com `REFERENCE_NOT_FOUND_EXPIRED` e grava `WagerTransactionRejected` na outbox.

---

## 6. Taxonomia de `FailureCode`, HTTP Status Codes e Ação no SQS

| Cenário | `failureCode` | HTTP Status | Ação no SQS | Justificativa |
| :--- | :--- | :---: | :---: | :--- |
| Saldo insuficiente em `BET` | `INSUFFICIENT_BALANCE` | `422` | `ACK` | Regra de negócio terminal (`REJECTED`); reenviar não muda o resultado. |
| Saldo insuficiente em reversão (`ROLLBACK` de `WIN`) | `REVERSAL_INSUFFICIENT_BALANCE` | `422` | `ACK` | Código distinto de `BET` (auditoria operacional diferente); terminal. |
| Moeda da transação diferente da wallet | `CURRENCY_MISMATCH` | `422` | `ACK` | Regra de negócio terminal (`REJECTED`). |
| Referência não chegou após 5 tentativas | `REFERENCE_NOT_FOUND_EXPIRED` | `422` | `ACK` | Expirado pelo `PendingReferenceWorker`; vira `REJECTED` terminal. |
| Referência incompatível (tipo, player, wallet, rodada ou valor) | `INVALID_REFERENCE` | `422` | `ACK` | Regra de negócio terminal (`REJECTED`). |
| Referência já revertida pelo mesmo `kind` | `REFERENCE_ALREADY_REVERSED` | `422` | `ACK` | Regra de negócio terminal (`REJECTED`); protegido por Partial Unique Index. |
| `kind = OPENING` enviado externamente | `INTERNAL_KIND_NOT_ALLOWED` | `422` | `ACK` | `OPENING` é estritamente interno na criação da wallet. |
| Referência ainda não chegou (aceite pendente) | — | `202` | `ACK` | Persistida como `PENDING_REFERENCE`; worker assume o reprocessamento. |
| Payload malformado (`NaN`, >2 casas, campos ausentes) | `INVALID_PAYLOAD` | `400` | `DLQ` | *Poison pill*: erro de contrato que nunca passará em retry; isolar na DLQ. |
| Wallet inexistente | `WALLET_NOT_FOUND` | `404` | `DLQ` | Referência a recurso inexistente; enviar para DLQ para investigação. |
| Mesma `Idempotency-Key` com `payloadHash` diferente | `IDEMPOTENCY_CONFLICT` | `409` | `DLQ` | Conflito de contrato do provedor (não é replay); isolar na DLQ. |
| Banco/SQS indisponível ou timeout transitório | `TRANSIENT_INFRA_ERROR` | `503` | `RETRY` | Não faz `ACK`; deixa visibilidade expirar para retry com backoff até a DLQ. |
