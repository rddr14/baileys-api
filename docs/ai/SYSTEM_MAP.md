# SYSTEM_MAP — baileys-api

Mapa da arquitetura atual e do alvo modular da refatoração P00 (Strangler Fig).
Atualizar sempre que mover ou criar módulos.

## Estado atual (`src/`)

| Arquivo | Linhas | Responsabilidade |
|---|---:|---|
| `src/server.js` | 69 | Bootstrap Express, middlewares, montagem de routers, auto-conexão de sessões. |
| `src/whatsapp.js` | 2217 | Núcleo Baileys: conexão, stores, webhooks, status, contatos, mensagens, diretório global. **Acima do limite.** |
| `src/routes.js` | 1848 | Rotas REST nativas `/api/*` (sessões, mensagens, chats, contatos, grupos, labels, catálogo, status). **Acima do limite.** |
| `src/evolutionRoutes.js` | 1446 | Camada de compatibilidade Evolution API v2. **Acima do limite.** |
| `src/globalDirectory.js` | 459 | Diretório global de contatos (SQLite). Acima do limite. |
| `src/sqliteAuthState.js` | 300 | Persistência de estado de autenticação (auth state) em SQLite. |
| `src/apiKeyAuth.js` | 57 | Middleware de autenticação por API key. |

## Alvo modular

```mermaid
graph TD
  server[src/server.js]

  server --> http[src/http/*]
  server --> routes[src/routes/*]
  server --> evo[src/evolution/*]
  server --> wa[src/whatsapp/*]

  http --> httpmw[middlewares: auth, cors, json]
  http --> httperr[error handling]

  routes --> routesess[sessions]
  routes --> routemsg[messages]
  routes --> routechat[chats & contacts]
  routes --> routegroup[groups]
  routes --> routelabel[labels]
  routes --> routestatus[status / catalog]

  evo --> evoinstance[instance]
  evo --> evomessage[message]
  evo --> evochat[chat]
  evo --> evogroup[group]

  wa --> waconn[connection & socket]
  wa --> wastore[store & persistence]
  wa --> wawebhook[webhooks]
  wa --> wacontact[contacts & directory]
  wa --> wamessage[message operations]
  wa --> wastatus[status / presence]

  routemsg --> wa
  routelabel --> wa
  wastore --> sqlite[src/sqliteAuthState.js]
  wacontact --> gdir[src/globalDirectory.js]
```

## Regras de dependência

- `src/http/*` não depende de domínio.
- `src/routes/*` e `src/evolution/*` dependem de `src/whatsapp/*` (via fachada).
- `src/whatsapp/*` não depende de routers (evita ciclos).
- Fachadas (`src/whatsapp.js`, `src/routes.js`, `src/evolutionRoutes.js`) mantêm os
  nomes exportados para preservar o contrato consumido por `src/server.js` e testes.

## Contrato

- Snapshot de exports de `whatsapp` e das rotas Express em `tests/snapshots/contracts.json`.
- Validar com `npm run test:contract` antes de concluir qualquer fase.
