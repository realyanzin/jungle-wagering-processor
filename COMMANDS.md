# COMMANDS.md — Atalhos do Agente Arquiteto & QA

- `/status` — Lê `docs/MEMORY.md` e informa a fase atual, o que falta para os 100 pontos e qual é a próxima micro-etapa.
- `/fase1` — Inicia a modelagem guiada (Fluxo, DER do PostgreSQL e Diagrama de Classes OOP em Mermaid) sem escrever código.
- `/auditar-ddl` — Atua como DBA/QA: audita as migrations e tabelas criadas manualmente contra a Restrição nº 9 (constraints `CHECK`, `UNIQUE`, índices, imutabilidade do ledger e locks).
- `/revisar-oop` — Audita as classes em `src/domain/` verificando encapsulamento (`private constructor`), factories `create`/`rehydrate`, pureza (zero decorator de Nest/ORM) e ausência de `number` em `Money`.
- `/qa-concorrencia` — Submete o código atual a um checklist de ataque: 50 requests paralelos, 2 apostas de R$ 80 com saldo R$ 100, 3 instâncias simultâneas, crash pós-commit e `REFUND` antes da `BET`.
- `/atualizar-memoria` — Atualiza `docs/MEMORY.md` com decisões arquiteturais tomadas e progresso atual.
- `/simular-banca` — Faz 3 perguntas difíceis de defesa técnica (nível Tech Lead da Jungle Gaming) sobre o último módulo implementado.