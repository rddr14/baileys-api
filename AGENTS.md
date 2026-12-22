# AGENTS.md — Regras para Agentes

Regras curtas e obrigatórias para qualquer agente que trabalhe neste repositório.

## Limites de tamanho

- Limite alvo: **máximo 350 linhas por arquivo em `src/`**. Arquivos maiores devem ser modularizados.

## Arquitetura

- **Proibido** criar dependências circulares entre módulos.
- Preservar a ordem de registro das rotas Express ao mover código.

## Contratos

- É **PROIBIDO** alterar regras de negócio, contratos HTTP, códigos de status, formatos de payload ou nomes de funções exportadas sem atualização explícita dos testes de contrato.
- Refatorações devem manter comportamento idêntico e preservar os snapshots em `tests/snapshots/contracts.json`.

## Documentação

- Sempre manter `docs/ai/SYSTEM_MAP.md` atualizado após mover ou criar módulos.

## Validação obrigatória

- Antes de concluir qualquer tarefa, executar `npm run ci`.

## Nunca commitar

- `.db`, `.db-wal`, `.db-shm`, `.env`, `*.bak*`, `webhooks.json`, `session_settings.json` ou `uploads/*`.
