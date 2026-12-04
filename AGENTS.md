# AGENTS.md — Regras para Agentes

Regras curtas e obrigatórias para qualquer agente que trabalhe neste repositório.

## Limites de tamanho

- Limite alvo: **máximo 350 linhas por arquivo em `src/`**. Arquivos maiores devem ser modularizados.

## Arquitetura

- **Proibido** criar dependências circulares entre módulos.
- Preservar a ordem de registro das rotas Express ao mover código.

## Refatoração (P00)

- É **PROIBIDO** alterar regras de negócio, contratos HTTP, códigos de status, formatos de payload ou nomes de funções exportadas.
- Refatoração é movimentação de código com comportamento idêntico (Strangler Fig), não reescrita.

## Documentação

- Sempre manter `docs/ai/SYSTEM_MAP.md` atualizado após mover ou criar módulos.

## Validação obrigatória

- Antes de concluir qualquer fase, executar `/validar-fase`
  (ou `npm run test:contract` + `node --check`).

## Nunca commitar

- `.db`, `.db-wal`, `.db-shm`, `.env`, `*.bak*`, `webhooks.json` ou `uploads/*`.
