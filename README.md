# baileys-api

API REST em **Node.js 20** construída sobre [`@whiskeysockets/baileys`](https://github.com/WhiskeySockets/Baileys),
com **duas camadas de compatibilidade**:

- **API nativa Baileys** — rotas `/api/:sessionId/...` para controle total de sessões,
  mensagens, mídia, botões interativos, grupos, etiquetas, catálogo, status/stories e
  diretório global de contatos.
- **Camada de compatibilidade Evolution API v2** — rotas como
  `/message/sendText/:instance` e `/group/fetchAllGroups/:instance`, atendidas **com ou
  sem** o prefixo `/api`, permitindo que serviços PHP/Laravel (`EvolutionApiService.php`,
  `BaileysApiService.php`) funcionem sem alteração.

O projeto passou pelas fases **P00** (Strangler Fig, modularização sem mudar contrato),
**P0** (segurança de identificadores/secrets, anti-SSRF, limites e CORS),
**P1** (P1-1 SQLite WAL + shutdown gracioso, **P1-2 fila de webhooks**, P1-3
observabilidade/logs) e **P2** (P2-1 validação de borda, P2-2 segurança perimetral/rate
limit/cache, P2-3 Service Layer). Este documento reflete o estado atual do código.

> 🔐 **Segurança/LGPD:** este repositório **nunca** versiona `.env`, `.db`/WAL, secrets de
> webhook, `uploads/` nem dados pessoais. Os exemplos abaixo usam valores fictícios.

---

## Índice

1. [Visão geral e arquitetura](#1-visão-geral-e-arquitetura)
2. [Estrutura modular](#2-estrutura-modular)
3. [Variáveis de ambiente](#3-variáveis-de-ambiente)
4. [Segurança implementada](#4-segurança-implementada)
5. [Estabilidade e observabilidade](#5-estabilidade-e-observabilidade)
6. [Execução local](#6-execução-local)
7. [Produção com PM2](#7-produção-com-pm2)
8. [Docker](#8-docker)
9. [Testes e qualidade](#9-testes-e-qualidade)
10. [Referência rápida de endpoints](#10-referência-rápida-de-endpoints)
11. [Operação do servidor](#11-operação-do-servidor)

---

## 1. Visão geral e arquitetura

```mermaid
graph TD
  client[Cliente: PHP/Laravel, Painel web, cURL] -->|HTTP| app[src/app.js]
  server[src/server.js<br/>bootstrap] --> app
  server -->|listen + auto-connect| pm2[PM2 / Docker]

  app --> mw["Middlewares globais<br/>requestId · helmet · CORS · JSON/urlencoded · multer-errors"]
  app --> pub["Públicos<br/>/health · /docs · public/"]
  app --> gate["Gate ÚNICO apiKeyAuth<br/>(src/http/mounts.js)"]
  gate --> value["Espelhos de raiz P0-1<br/>valueRoutes"]
  gate --> native["/api → src/routes/*"]
  gate --> evo["/ e /api → src/evolution/*"]

  native --> services[src/services/*<br/>messaging · presence · contacts · context]
  evo --> services
  native --> fac["src/whatsapp.js (fachada)"]
  evo --> fac
  fac --> wa[src/whatsapp/*<br/>connection · lifecycle · store · webhooks · persistence]
  services --> wa
  wa --> sqlite[(SQLite WAL<br/>auth_info_*.db · global_directory.db)]
  wa --> files[(JSON atômico<br/>webhooks · settings · labels)]
  wa --> queue[[Fila de webhooks<br/>concorrência · retry · métricas]]
  queue -->|HTTP + HMAC| dest[Destino do webhook]
  native --> http[src/http/*<br/>helpers compartilhados]
  evo --> http
```

**Princípios arquiteturais:**

- **Gate único de autenticação** (`src/http/mounts.js`): `apiKeyAuth` roda uma única vez
  por requisição, protegendo nativas, Evolution e espelhos de raiz. As exceções com auth
  própria são o stream SSE e `POST /api/sse-token`.
- **`app.js` separado de `server.js`**: o app é testável sem `listen`/auto-conexão.
- **Service Layer** (`src/services/*`, sem estado e com dependência injetada) concentra a
  regra comum de envio/presença/identidade; rotas e Evolution viram **adaptadores de
  transporte** finos. Fluxo unidirecional `routes|evolution → services → builtins`.
- **Sem dependências circulares** entre módulos (validado por `npm run check:cycles`).

---

## 2. Estrutura modular

```
src/
├── server.js            # bootstrap: .env, avisos, createApp, auto-connect, GC, shutdown
├── app.js               # composição Express (CORS, helmet, JSON limit, /health, /docs)
├── apiKeyAuth.js        # API key (fail-closed em produção)
├── routes.js            # agregador nativo (ordem histórica exata)
├── evolutionRoutes.js   # agregador Evolution (ordem histórica exata)
├── whatsapp.js          # fachada que reexporta src/whatsapp/*
├── sqliteAuthState.js   # auth state em SQLite (WAL)
├── globalDirectory.js   # diretório global de contatos (SQLite WAL)
├── globalDirectorySchema.js
│
├── http/                # infraestrutura HTTP sem domínio
│   ├── mounts.js · middlewares.js · uploads.js · sessionUrlGuard.js
│   ├── cors.js · securityHeaders.js · rateLimit.js · requestContext.js
│   ├── sseClients.js · sseTokens.js · shutdown.js · metrics.js
│   ├── jid.js · validation.js · validationValues.js · validationLimits.js
│   └── buttons.js · messagePreview.js
│
├── routes/              # API nativa (/api/*)  — 73 rotas
│   ├── sessions.js · chats.js · chatsSaveDevice.js · messages.js
│   ├── messagesButtons.js · presence.js · groups.js · labels.js
│   ├── catalog.js · statuses.js · directory.js · sse.js · health.js
│   └── valueRoutes.js
│
├── evolution/           # compatibilidade Evolution v2 — 41 rotas
│   ├── instances.js · webhooks.js · messages.js · sendButtons.js
│   ├── chats.js · findContactsHelper.js · findMessages.js
│   ├── groups.js · labels.js · statuses.js · shared.js · valueRoutes.js
│
├── services/            # Service Layer (P2-3), sem estado
│   ├── context.js · messaging.js · presence.js · contacts.js
│
├── whatsapp/            # domínio Baileys
│   ├── connection.js · connectionHandler.js · lifecycle.js · state.js
│   ├── store.js · persistence.js · deliveryAck.js
│   ├── contacts.js · contactsBatch.js · identities.js · messages.js
│   ├── statuses.js · statusOperations.js · profileStatus.js
│   └── webhooks.js · webhookQueue.js · webhookQueueHelpers.js · webhookQueueMetrics.js
│
└── utils/               # utilidades sem dependência de domínio
    ├── logger.js · memoryCache.js · atomicWrite.js · sqlite.js
    ├── ssrf.js · uploadCleanup.js · sessionId.js · onWhatsAppCache.js
```

> Detalhamento por arquivo (responsabilidades, exports e regras de dependência) em
> [`docs/ai/SYSTEM_MAP.md`](docs/ai/SYSTEM_MAP.md).

**Limite de tamanho (AGENTS.md):** máximo alvo de **350 linhas** por arquivo em `src/`
(a exceção histórica aprovada é `globalDirectory.js`). Ao mover rotas, **preserve a ordem
de registro** — ela faz parte do contrato HTTP (garantido pelo snapshot em `tests/`).

---

## 3. Variáveis de ambiente

Fonte da verdade: `src/**` (lidas em runtime) + `.env.example`. Copie o exemplo e ajuste:

```bash
cp .env.example .env
```

**Obrigatoriedade:** em `NODE_ENV=production` são **efetivamente obrigatórias**
`API_KEYS` (ou `API_KEY`) e recomenda-se `CORS_ORIGINS`. Em dev/teste a API funciona sem
essas chaves. Todas as demais têm padrão seguro.

### 3.1 Aplicação e ambiente

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `PORT` | não | `3000` | Porta HTTP do app e do painel. |
| `NODE_ENV` | recomendado | `development` | `production` ativa auth fail-closed, CORS restritivo e log JSON; `test` desativa GC de uploads. |
| `JSON_BODY_LIMIT` | não | `25mb` | Limite de corpo JSON/urlencoded (compatível com base64 da Evolution). |
| `TRUST_PROXY` | não | vazio | `trust proxy` do Express para IP real (rate limit). `true`=1 hop, número=N hops, texto=sub-redes (ex.: `loopback`). |
| `UPLOADS_DIR` | não | `./uploads` | Diretório de uploads temporários. |

### 3.2 Autenticação e CORS

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `API_KEYS` | **sim (prod)** | vazio | API keys aceitas (CSV). Headers `x-api-key`, `apikey` ou `Authorization: Bearer`. |
| `API_KEY` | alias | vazio | Alias legado (CSV) somado a `API_KEYS`. |
| `CORS_ORIGINS` | **sim (prod)** | vazio | Origens exatas permitidas (CSV). Sem lista em produção: só same-origin; demais bloqueadas. |

### 3.3 Webhooks

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `WEBHOOK_FALLBACK_ENABLED` | não | `false` | Ativa webhook de fallback para sessões **sem** webhook próprio. |
| `WEBHOOK_FALLBACK_URL` | não | `http://localhost:8000/api/whatsapp/webhook` | URL do fallback. |
| `WEBHOOK_URL` | não | vazio | Alias legado de fallback (usado se `WEBHOOK_FALLBACK_URL` vazio). |
| `WEBHOOK_SECRET` | não | vazio | Secret global (vazio = sem assinatura). Sobrescrevível por sessão em `webhooks.json`. |
| `WEBHOOK_SECRET_MODE` | não | `simple` | `simple` (secret literal) ou `hmac` (HMAC-SHA256 hex do corpo). |
| `WEBHOOK_SECRET_HEADER` | não | `x-webhook-secret` | Header que carrega o secret/assinatura. |
| `WEBHOOK_ALLOWED_HOSTS` | não | vazio | Hosts/IPs privados/loopback permitidos para webhooks (CSV, case-insensitive). Metadata de cloud é **sempre** bloqueada. |
| `WEBHOOK_MAX_CONCURRENCY` | não | `8` | Envios simultâneos máximos. |
| `WEBHOOK_MAX_QUEUE_SIZE` | não | `500` | Itens pendentes em memória; excedeu → descarte (`dropped`). |
| `WEBHOOK_TIMEOUT_MS` | não | `10000` | Timeout por tentativa (AbortController). |
| `WEBHOOK_MAX_RETRIES` | não | `3` | Tentativas extras (só erros transitórios). |
| `WEBHOOK_RETRY_BASE_MS` | não | `1000` | Base do backoff exponencial + jitter (0–30%, teto 30s). |

### 3.4 Segurança P0-2 (SSRF, upload, disco)

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `MEDIA_DOWNLOAD_MAX_BYTES` | não | `52428800` (50MB) | Tamanho máximo de mídia baixada por URL externa. |
| `MEDIA_DOWNLOAD_TIMEOUT_MS` | não | `20000` | Timeout de download externo (modo estrito anti-SSRF). |
| `UPLOAD_MAX_BYTES` | não | `52428800` (50MB) | Limite de arquivo no multer (acima → HTTP 413). |
| `UPLOAD_ORPHAN_TTL_MS` | não | `3600000` (1h) | Idade mínima para o GC remover órfãos de `uploads/`. |

### 3.5 Limites de borda e lotes (P2-1)

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `TYPING_DELAY_MIN_MS` / `TYPING_DELAY_MAX_MS` | não | `0` / `15000` | Faixa do `typingDelay`/`delay` de digitação. |
| `PRESENCE_DURATION_MIN_MS` / `PRESENCE_DURATION_MAX_MS` | não | `0` / `15000` | Faixa de `duration` de presença. |
| `DIRECTORY_SYNC_MAX_ITEMS` | não | `5000` | Lote máximo em `/directory/sync-crm` (acima → 400 `BATCH_TOO_LARGE`). |
| `GROUP_PARTICIPANTS_MAX_ITEMS` | não | `1000` | Lote máximo de `participants` em grupos. |

### 3.6 Rate limit, SSE e cache (P2-2)

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `RATE_LIMIT_AUTH_WINDOW_MS` / `RATE_LIMIT_AUTH_MAX` | não | `60000` / `30` | Janela e teto por IP para `sse-token`/auth. |
| `RATE_LIMIT_SESSION_WINDOW_MS` / `RATE_LIMIT_SESSION_MAX` | não | `60000` / `30` | Criar/resetar/deletar sessão e logout. |
| `RATE_LIMIT_BULK_WINDOW_MS` / `RATE_LIMIT_BULK_MAX` | não | `60000` / `120` | Envios/disparos em massa. |
| `RATE_LIMIT_SYNC_WINDOW_MS` / `RATE_LIMIT_SYNC_MAX` | não | `60000` / `30` | `/directory/sync-crm`. |
| `SSE_MAX_CLIENTS` | não | `50` | Conexões SSE simultâneas (excedeu → 429). |
| `ONWHATSAPP_CACHE_TTL_MS` | não | `900000` (15min) | TTL do cache de `onWhatsApp`. |
| `ONWHATSAPP_CACHE_MAX_ENTRIES` | não | `5000` | Teto de entradas (LRU) do mesmo cache. |

### 3.7 Observabilidade, botões, boot e memória

| Variável | Obrigatória | Padrão | Função |
|---|---|---|---|
| `LOG_LEVEL` | não | `info` | `debug`/`info`/`warn`/`error`/`silent` do logger estruturado. |
| `LOG_FORMAT` | não | `json` em prod, `text` fora | `json` (linha única) ou `text`. |
| `WA_LOG_LEVEL` | não | `error` | Nível do logger interno do Baileys. |
| `GROUP_CACHE_MAX_ENTRIES` | não | `500` | Cap do cache de grupos por sessão (TTL 5min). |
| `PUSHNAME_INDEX_MAX_ENTRIES` | não | `50000` | Cap do índice em memória `jid → pushName`. |
| `BUTTONS_MODE` | não | `smart_fallback` | Modo global de botões: `smart_fallback`/`dual`/`text_only`/`button_only`. |
| `BUTTONS_FALLBACK_TIMEOUT_MS` | não | `12000` | Espera pelo 2º check antes do fallback em texto. |
| `BOOT_CONNECT_CONCURRENCY` | não | `2` (máx. 3) | Sessões conectadas em paralelo no boot. |
| `BOOT_CONNECT_STAGGER_MS` | não | `750` | Intervalo entre lotes de auto-conexão. |
| `RECONNECT_MAX_ATTEMPTS` | não | `8` | Tentativas de reconexão por sessão antes de desistir. |

> Tabela completa e comentada em [`.env.example`](.env.example).

---

## 4. Segurança implementada

- **Validação de `sessionId`/`instance`** (`utils/sessionId.js`): regex
  `^[a-zA-Z0-9_-]{1,64}$`. Defesa em **três camadas** — guard de URL no agregador
  (`http/sessionUrlGuard.js`), validação no handler (`http/middlewares.js`) e no domínio
  (SQLite, labels, contenção de caminho via `resolveInsideBase`). Identificador inválido →
  HTTP 400 sem stacktrace e sem tocar no filesystem (bloqueia path traversal/`%2e`).
- **Auth fail-closed em produção** (`apiKeyAuth.js`): sem `API_KEYS`/`API_KEY` em
  `NODE_ENV=production`, as rotas de API respondem **HTTP 503** e o boot loga erro crítico.
  Comparação de chave em tempo constante (`timingSafeEqual`).
- **Token SSE** (`http/sseTokens.js` + `routes/sse.js`): `POST /api/sse-token` emite token
  de 32 bytes, **uso único**, TTL 60s. O stream aceita header de API key **ou**
  `?sseToken=`; a API key permanente **nunca** é aceita na query.
- **Anti-SSRF** (`utils/ssrf.js`): só `http(s)`, DNS resolvido e **todos** os IPs validados
  (IPv4/IPv6/IPv4-mapped). Metadata de cloud sempre bloqueada; loopback/privados liberados
  em webhooks só via `WEBHOOK_ALLOWED_HOSTS`. Downloads externos com redirects manuais
  revalidados (até 3), timeout e limite de tamanho.
- **Helmet** (`http/securityHeaders.js`): CSP completa só em HTML (`/docs`, painel), sem
  quebrar EventSource/API JSON; `nosniff`, `x-powered-by` removido.
- **Rate limit** (`http/rateLimit.js`, `express-rate-limit`): presets `auth`/`session`/
  `bulk`/`sync` por IP (respeitando `TRUST_PROXY`). Excedeu → **HTTP 429** com
  `Retry-After` e `code: RATE_LIMITED`.
- **Limites de payload** (`app.js` + `http/uploads.js`): JSON/urlencoded `JSON_BODY_LIMIT`
  (`25mb`); multer `UPLOAD_MAX_BYTES` (413 acima). Upload só ocorre após sessão válida.
- **GC de `uploads/`** (`utils/uploadCleanup.js`): cleanup por requisição + varredura
  periódica de órfãos (`UPLOAD_ORPHAN_TTL_MS`), desativado em `NODE_ENV=test`.
- **CORS** (`http/cors.js`): allowlist de origens exatas; sem `Origin` sempre aceito;
  produção sem allowlist bloqueia cross-origin e antecipa aviso no boot.
- **Sem vazamento de secrets:** listagens nunca serializam `secret` de webhook; logs
  redigem campos sensíveis; métricas não incluem JIDs/chaves.

---

## 5. Estabilidade e observabilidade

- **SQLite WAL** (`utils/sqlite.js`): `journal_mode=WAL`, `synchronous=NORMAL`,
  `busy_timeout=5000` e **checkpoint** (`wal_checkpoint(TRUNCATE)`) + `close()` no
  encerramento (auth de cada sessão e diretório global).
- **Graceful shutdown** (`http/shutdown.js`): em `SIGINT`/`SIGTERM` (idempotente) para o
  GC/sweeps e a fila de webhooks, encerra SSE, `server.close()`, fecha sockets Baileys sem
  reconectar, faz checkpoint+close dos SQLite e, se estourar ~10s, força `exit(1)`.
  Combinado ao `kill_timeout: 15000` do PM2, **sem SIGKILL prematuro**.
- **Fila de webhooks** (`whatsapp/webhookQueue*.js`, P1-2): concorrência limitada, timeout
  por tentativa (`AbortController`), retry com **backoff exponencial + jitter** apenas para
  erros transitórios, fila limitada (descarte contabilizado) e métricas por sessão.
- **`GET /health`** (público): liveness com `uptimeSec`/`timestamp`; **503
  `shutting_down`** durante o desligamento.
- **`GET /api/metrics`** (autenticado): uptime, `pid`, versão Node, memória, sessões por
  estado (sem identificadores), SSE ativos, métricas de webhooks e status de uploads.
- **Logs estruturados** (`utils/logger.js`): `LOG_LEVEL`/`LOG_FORMAT`, com `redact`
  automático de `secret`/`apikey`/`authorization`/`token`/`password`; correlação via
  `X-Request-Id` por requisição.
- **Caches limitados** (`utils/memoryCache.js`): LRU + TTL por entrada para ACKs, ACKs
  pendentes, cache de grupos e receipts de status; sweep único (`unref`) parado no shutdown.

---

## 6. Execução local

Pré-requisitos: **Node.js 20 LTS** e toolchain de build (para `better-sqlite3`).

```bash
# 1) Dependências
npm ci            # ou: npm install

# 2) Ambiente local
cp .env.example .env
# edite .env (em dev pode deixar API_KEYS vazio)

# 3) Rodar com reload automático
npm run dev       # node --watch src/server.js

# 4) Ou modo produção local
npm start
```

- API: `http://localhost:3000/api` · Painel: `http://localhost:3000/` ·
  Documentação interativa: `http://localhost:3000/docs`.
- Conexão de sessão: `POST /api/:sessionId/start` e leia o QR via `GET /api/:sessionId/qr`
  (ou pelo painel).
- Em `NODE_ENV=production` **sempre** configure `API_KEYS` e `CORS_ORIGINS`.

---

## 7. Produção com PM2

```bash
npm ci --omit=dev
cp .env.example .env      # defina API_KEYS e CORS_ORIGINS (NÃO versione)
npm run check && npm run check:cycles
pm2 start ecosystem.config.js
pm2 save
pm2 startup               # habilita no boot (siga a instrução exibida)
```

`ecosystem.config.js`: instância única (`instances: 1` — o estado é em memória),
`autorestart: true`, `max_memory_restart: '1G'`, `kill_timeout: 15000`
(`NODE_ENV=production`, `PORT=3000`).

```bash
pm2 status
pm2 logs baileys-api
pm2 restart baileys-api    # shutdown gracioso; nunca use kill -9
curl -fsS http://127.0.0.1:3000/health
```

> Fluxo completo de **deploy, restart, rollback, troubleshooting e backup**:
> [`docs/OPERACAO_SERVIDOR.md`](docs/OPERACAO_SERVIDOR.md).

---

## 8. Docker

```bash
cp .env.example .env
docker compose up -d --build
docker compose logs -f
```

- Base `node:20-bullseye-slim`, `npm install --omit=dev`, `EXPOSE 3000`,
  `CMD ["npm", "start"]`.
- O `.dockerignore` exclui: `node_modules/`, `npm-debug.log*`, `*.log`, `.git/`,
  `.gitignore`, `.env`/`.env.*` (exceto `.env.example`), `*.bak*`/`*.orig`/`*.rej`, bancos e
  sessões Baileys (`*.db*`, `auth_info_baileys_*`, `sessions/`, `baileys_store.json`),
  estado de runtime (`session_settings.json`, `webhooks.json`, `global_directory.db`,
  `labels_*.json`, `label_assocs_*.json`, `uploads/`), `coverage/` e `.DS_Store` — o estado
  persistido deve ir por **volume**, nunca para a imagem.
- Monte `uploads/` e os arquivos de estado em volumes para sobreviver a recriações do
  container.

---

## 9. Testes e qualidade

| Comando | O que faz |
|---|---|
| `npm test` | Suíte completa (`node --test tests/*.test.js`): contrato, módulos, smoke HTTP, segurança P0-1/2/3, estabilidade P1, webhooks, observabilidade P1-3, robustez, validação P2-1, segurança/cache P2-2, integração P2-3. |
| `npm run test:contract` | Snapshot de contrato: **73 rotas nativas + 41 Evolution + 42 exports** de `whatsapp`. |
| `npm run test:snapshot` | Regenera o snapshot (`UPDATE_SNAPSHOT=1`) — só quando o contrato muda **de propósito**. |
| `npm run check` | `node --check` em todos os `.js` de `src/` e `tests/`. |
| `npm run check:cycles` | Detector de dependências circulares (`scripts/check-cycles.js`). |
| `npm run ci` | `check` → `check:cycles` → `test:contract` → `test`. |

**CI** (`.github/workflows/ci.yml`): roda em **Node 20** (`ubuntu-latest`) com
`NODE_ENV=test`, `LOG_LEVEL=silent`, `npm ci` e os passos acima, sem segredos nem dados
de produção. Todos os testes usam SQLite em memória e diretórios temporários.

> Regra do repositório: **antes de concluir qualquer fase**, execute `/validar-fase`
> (ou `npm run test:contract` + `node --check`).

---

## 10. Referência rápida de endpoints

Documentação interativa completa em **`/docs`**. Abaixo, os grupos principais.

### API nativa (`/api/:sessionId/...`)

| Grupo | Exemplos |
|---|---|
| Sessões | `GET /api/sessions` · `POST /:sessionId/start` · `GET /:sessionId/status` · `GET /:sessionId/qr` · `POST /:sessionId/logout` · `DELETE /:sessionId/session` |
| Webhook/settings | `GET/POST/DELETE /:sessionId/webhook` · `GET/PUT /:sessionId/online-status` · `GET/PUT /:sessionId/button-settings` |
| Mensagens | `POST /:sessionId/messages/text` · `.../media` · `.../location` · `.../poll` · `.../contact` · `.../react` · `.../read` · `POST /:sessionId/messages/buttons` · `.../messages/copy` · `GET /:sessionId/messages/download-media/:messageId` |
| Presença | `POST /:sessionId/presence` |
| Chats/contatos | `GET /:sessionId/chats` · `POST /:sessionId/chats/mark-unread` · `.../chats/fetch-history` · `GET /:sessionId/contacts` · `POST /:sessionId/contacts/update` · `.../contacts/sync` · `.../contacts/save-device` |
| Perfil/número | `GET /:sessionId/check-number` · `GET /:sessionId/profile/:phone` |
| Grupos | `GET /:sessionId/groups` · `GET /:sessionId/groups/:groupJid` · `GET/POST /:sessionId/groups/:groupJid/participants` · `POST /:sessionId/groups/create` |
| Etiquetas | `GET /:sessionId/labels` · `POST /:sessionId/labels/create` · `DELETE /:sessionId/labels/:labelId` · `.../labels/chat/add` · `.../chat/remove` · `.../message/add` · `.../message/remove` |
| Catálogo | `POST /:sessionId/catalog` · `.../collections` · `.../product-create|update|delete` |
| Status/stories | `POST /:sessionId/status/text|media|send|delete` · `DELETE /:sessionId/status/:messageId` · `GET /:sessionId/status/list` · `POST /:sessionId/status/read|react` · `GET/PUT/POST /:sessionId/status/privacy` · `POST/GET/PUT /:sessionId/profile/status` |
| Diretório global | `GET /api/directory/stats` · `GET /api/directory/resolve/:query` · `POST /api/directory/sync-crm` |
| SSE | `POST /api/sse-token` · `GET /api/atendimento-events/stream` · `POST /api/atendimento-events/emit` |
| Observabilidade | `GET /health` (público) · `GET /api/metrics` (autenticado) |

### Compatibilidade Evolution API v2 (`/:instance` — com ou sem `/api`)

| Grupo | Endpoints |
|---|---|
| Instância | `GET /instance/fetchInstances` · `POST /instance/create` · `GET /instance/connect/:instance` · `GET /instance/connectionState/:instance` · `DELETE /instance/logout/:instance` · `DELETE /instance/delete/:instance` · `PUT /instance/update/:instance` |
| Webhook | `GET /webhook/find/:instance` · `POST /webhook/set/:instance` |
| Mensagens | `POST /message/sendText|sendMedia|sendWhatsAppAudio|sendLocation|sendContact|sendPoll|reaction|forwardMessage|forwardMessages|sendButtons|sendStatus/:instance` |
| Chats | `POST /chat/whatsappNumbers|sendPresence|markMessageAsRead|markChatUnread|findChats|findContacts|updateContact|syncContacts|fetchHistoryOnDemand|saveContactOnDevice|findMessages|getBase64FromMediaMessage|fetchProfilePictureUrl|updateProfileStatus|fetchProfileStatus/:instance` · `GET /chat/findContacts/:instance` |
| Grupos | `GET /group/fetchAllGroups/:instance` · `GET /group/participants/:instance` · `POST /group/updateParticipant/:instance` |
| Etiquetas | `GET /label/findLabels/:instance` · `POST /label/handleLabel/:instance` |

---

## 11. Operação do servidor

- **Runbook operacional** (inventário sanitizado, deploy/restart/rollback,
  troubleshooting, backup): [`docs/OPERACAO_SERVIDOR.md`](docs/OPERACAO_SERVIDOR.md).
- **Mapa técnico do sistema** (por arquivo, dependências e fases): 
  [`docs/ai/SYSTEM_MAP.md`](docs/ai/SYSTEM_MAP.md).
- **Documentação interativa** em runtime: `GET /docs`.
