# Plano de Estudos Personalizado — Distributed Wagering Processor

> **Lembrete importante:** este desafio da Jungle Gaming cobre temas de nível **Pleno/Sênior** (sistemas distribuídos, concorrência e arquitetura financeira). Você **não** precisa dominar tudo de uma vez — estude na ordem abaixo, um bloco por semana (ou um conceito por dia), sempre conectando com o que já construímos aqui.

---

## Bloco 1 — Fundamentos de TypeScript & OOP (Prioridade Máxima — Fase 3)
*O que você precisa para ler e escrever qualquer classe do projeto sem se sentir perdido:*
1. **Tipos básicos e Interfaces (`interface MoneyProps`):** como descrever o formato de um objeto/JSON.
2. **Classes, `public` / `private` / `readonly` e `this`:** o que fica protegido dentro da classe e o que fica visível fora.
3. **Construtor privado (`private constructor`) + Métodos Estáticos (`static from(...)`):** padrão *Factory Method* para garantir que nenhum objeto nasça inválido (*Always-Valid Domain Model*).
4. **Herança (`extends`) e `override`:** usado em `Migration`, erros customizados (`extends Error`) e `IntegrationEvent<T>`.
5. **Regex básico (`/^[A-Z]{3}$/`, `/^\d+(\.\d{1,2})?$/`):** validar formato de texto (moeda, valor decimal) sem gambiarra.
6. **Imutabilidade & `Decimal` (`decimal.js`):** por que `0.1 + 0.2 !== 0.3` em JavaScript e por que dinheiro nunca usa `number`.

## Bloco 2 — PostgreSQL & Integridade de Dados (Já praticamos na Fase 2!)
*Você já construiu e testou isso de verdade:*
1. **Constraints (`PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, `CHECK`):** travar regras no banco, não só no código.
2. **Partial Unique Index (`CREATE UNIQUE INDEX ... WHERE ...`):** como impedimos dois `REFUND`s sobre a mesma aposta.
3. **Triggers (`BEFORE UPDATE OR DELETE`):** como tornamos `wallet_ledger_entries` imutável (*append-only*).
4. **Transações SQL (`BEGIN ... COMMIT / ROLLBACK`) e Locks (`SELECT ... FOR UPDATE`):** como evitar *race condition* e *lost update* quando 2 apostas chegam juntas.
5. **Migrations versionadas e reversíveis (`up` e `down`):** evoluir o banco sem quebrar produção.

## Bloco 3 — Backend com NestJS + MikroORM (Fase 4)
1. **Injeção de Dependência (DI) no NestJS:** `@Injectable()`, Controllers, Modules e Providers.
2. **Unit of Work e `em.transactional()` no MikroORM:** como gravar várias tabelas na mesma transação SQL e isolar requisições (`allowGlobalContext: false`).
3. **Idempotência HTTP (`Idempotency-Key` + `payloadHash` SHA-256 canônico):** diferença entre *replay* (mesma chave, mesmo payload → retorna resposta original) e *conflito* (mesma chave, payload diferente → `409 Conflict`).
4. **Códigos HTTP na prática:** `200`, `201`, `202`, `400`, `404`, `409`, `422`, `503`.

## Bloco 4 — Sistemas Distribuídos & Mensageria (Fase 5 & 6)
1. **Entrega *At-Least-Once* no AWS SQS FIFO + DLQ (`RedrivePolicy`):** por que mensagens duplicam ou chegam fora de ordem.
2. **Padrão Inbox (`inbox_messages`):** deduplicação persistente por `(consumer_name, message_id)`.
3. **Padrão Transactional Outbox (`outbox_messages`) + `FOR UPDATE SKIP LOCKED`:** publicar eventos com segurança após o `COMMIT` com 3+ servidores rodando juntos.
4. **Backoff Exponencial e Graceful Shutdown (`SIGTERM`):** lidar com falhas temporárias sem derrubar o sistema nem perder mensagens em andamento.

---

## Como estudar sem travar (Método 15 minutos)
- **Antes da apresentação:** leia [docs/PRESENTATION.md](PRESENTATION.md) em voz alta — ele traduz cada tópico acima para a forma exata de explicar na entrevista.
- **No dia a dia:** escolha **apenas 1 item** de um bloco por vez, leia o trecho correspondente no nosso código e tente explicar em 2 frases com suas próprias palavras.
