# baileys-api

API REST multi-sessão para WhatsApp baseada em `@whiskeysockets/baileys` v7, Express 5 e SQLite WAL — leve, sem dependência de Postgres ou Redis, com dupla camada de endpoints (API Nativa + compatibilidade Evolution API v2), painel web e foco em segurança para produção.

[![Node.js 20 LTS](https://img.shields.io/badge/Node.js-20%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Baileys v7](https://img.shields.io/badge/Baileys-v7-25D366?logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![Express 5](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/wal.html)

[Início Rápido](#início-rápido-2-minutos) · [Exemplos](#exemplos-práticos-curl) · [Webhooks](#webhooks--assinatura-hmac) · [Documentação da API](#referência-rápida-de-endpoints) · [Docker](#produção-pm2--docker) · [Segurança](#arquitetura--segurança)

---

## Principais Recursos

- **Multi-sessão leve com SQLite WAL:** persistência de autenticação, histórico e metadados em disco sem necessidade de Postgres, Redis ou filas externas.
- **Dupla camada de API:**
  - **API Nativa** em `/api/:sessionId/...` (**78 rotas**).
  - **Compatibilidade Evolution API v2** com ou sem prefixo `/api` (**46 rotas**).
- **Painel web e documentação interativa:** interface visual em `/` e Swagger/OpenAPI interativo em `/docs`.
- **Botões interativos Pix / 2FA (`cta_copy`):** envio com proteção e modos `smart_fallback`, `dual`, `text_only` e `button_only`.
- **Agenda global de contatos isolada por sessão:** precedência determinística `manual > crm > agenda > vcard`, resolução LID ↔ PN e limpeza por TTL.
- **Fila de webhooks resiliente:** concorrência limitada, retry com backoff exponencial + jitter, assinatura `HMAC-SHA256` e modo **Outbox/DLQ persistente** em SQLite (opcional).
- **Segurança pronta para produção:** postura fail-closed, API key escopada por sessão, validação em 3 camadas de `sessionId`, proteção anti-SSRF, rate limit, Helmet seletivo e SSE com token efêmero de uso único.

---

## Início Rápido (2 minutos)

### Opção A: Docker Compose

```bash
cp .env.example .env
# Edite API_KEYS e CORS_ORIGINS no .env
docker compose up -d
```

### Opção B: Node.js 20 local

```bash
npm ci
cp .env.example .env
# Edite API_KEYS e CORS_ORIGINS no .env
npm start
```

Após subir, acesse:

- **API:** `http://localhost:3000/api`
- **Painel Web:** `http://localhost:3000/`
- **Documentação Interativa:** `http://localhost:3000/docs`

---

## Exemplos Práticos (`curl`)

Substitua `SUA_API_KEY` pela chave configurada em `API_KEYS`.

### Criar/iniciar sessão, obter QR e consultar status

```bash
# 1. Iniciar sessão
curl -X POST http://localhost:3000/api/minha_sessao/start \
  -H "x-api-key: SUA_API_KEY"

# 2. Obter QR Code
curl http://localhost:3000/api/minha_sessao/qr \
  -H "x-api-key: SUA_API_KEY"

# 3. Consultar status da conexão
curl http://localhost:3000/api/minha_sessao/status \
  -H "x-api-key: SUA_API_KEY"
```

### Enviar texto: API Nativa vs Evolution API v2

**API Nativa** (`POST /api/:sessionId/messages/text`):

```bash
curl -X POST http://localhost:3000/api/minha_sessao/messages/text \
  -H "x-api-key: SUA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "number": "5511999999999",
    "message": "Olá via API Nativa!",
    "typingDelay": 800
  }'
```

**Evolution API v2** (`POST /message/sendText/:instance`):

```bash
curl -X POST http://localhost:3000/message/sendText/minha_sessao \
  -H "apikey: SUA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "number": "5511999999999",
    "text": "Olá via compatibilidade Evolution v2!"
  }'
```

### Enviar botão Pix Copia e Cola

```bash
curl -X POST http://localhost:3000/api/minha_sessao/messages/buttons \
  -H "x-api-key: SUA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "number": "5511999999999",
    "title": "Pagamento Pix",
    "body": "Copie o código abaixo para concluir seu pedido.",
    "footer": "Válido por 30 minutos",
    "protectionMode": "smart_fallback",
    "buttons": [
      {
        "type": "copy",
        "text": "Copiar código Pix",
        "value": "00020126580014BR.GOV.BCB.PIX0136exemplo-chave-pix5204000053039865802BR"
      }
    ]
  }'
```

---

## Webhooks & Assinatura HMAC

### Cadastro de webhook

```bash
curl -X POST http://localhost:3000/api/minha_sessao/webhook \
  -H "x-api-key: SUA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://seu-sistema.exemplo.com/webhook",
    "secret": "segredo-compartilhado-forte",
    "signMode": "hmac"
  }'
```

### Formato do payload e eventos emitidos

Todas as entregas seguem o envelope:

```json
{
  "sessionId": "minha_sessao",
  "event": "messages.upsert",
  "data": {}
}
```

Eventos suportados:

- `messages.upsert`
- `messages.update`
- `message-receipt.update`
- `status.upsert`
- `status.receipt`
- `connection.update`
- `labels.edit`
- `labels.association`

### Verificando a assinatura HMAC-SHA256 (Node.js)

No modo `hmac`, o servidor envia a assinatura no header `x-webhook-secret`. Valide em tempo constante com `crypto.timingSafeEqual`:

```js
import crypto from 'node:crypto';

export function verificarAssinaturaWebhook(rawBody, headerSignature, secret) {
  if (!headerSignature || !secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(headerSignature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
```

### Outbox / DLQ persistente (opcional)

Por padrão, a fila de webhooks opera em memória com retry e backoff exponencial + jitter. Para durabilidade entre reinícios e inspeção de falhas (DLQ), ative o modo SQLite:

```env
WEBHOOK_OUTBOX_ENABLED=true
WEBHOOK_OUTBOX_DB=/data/webhook-outbox.sqlite
WEBHOOK_OUTBOX_MAX_ATTEMPTS=5
```

---

## Configuração (Variáveis de Ambiente)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `PORT` | `3000` | Porta HTTP do servidor. |
| `NODE_ENV` | `development` | Ambiente de execução (`production` ativa endurecimentos fail-closed). |
| `API_KEYS` | *(obrigatória em prod)* | Lista de chaves de API válidas separadas por vírgula. |
| `CORS_ORIGINS` | *(vazio)* | Origens permitidas para CORS separadas por vírgula. |
| `BAILEYS_DATA_DIR` | `./data` | Diretório base de dados SQLite, sessões e estado. |
| `UPLOADS_DIR` | `<BAILEYS_DATA_DIR>/uploads` | Diretório de uploads temporários de mídia. |
| `TRUST_PROXY` | `false` | Configuração de proxy reverso para IP real e rate limit. |
| `WEBHOOK_SECRET` | *(vazio)* | Segredo global padrão para webhooks quando não definido na sessão. |
| `WEBHOOK_SECRET_MODE` | `plain` | Modo de assinatura (`hmac` recomendado para produção). |
| `WEBHOOK_ALLOWED_HOSTS` | *(vazio)* | Allowlist opcional de hosts de destino de webhook (anti-SSRF). |
| `WEBHOOK_OUTBOX_ENABLED` | `false` | Habilita Outbox/DLQ persistente em SQLite para webhooks. |

<details>
<summary>Todas as variáveis avançadas</summary>

- **Webhooks / fila:** `WEBHOOK_OUTBOX_DB`, `WEBHOOK_OUTBOX_MAX_ATTEMPTS`, `WEBHOOK_CONCURRENCY`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_RETRY_ATTEMPTS`, `WEBHOOK_RETRY_BASE_MS`, `WEBHOOK_MAX_QUEUE_SIZE`.
- **Mídia / upload:** `MAX_UPLOAD_SIZE_MB`, `UPLOAD_CLEANUP_INTERVAL_MS`, `UPLOAD_TTL_MS`, `MEDIA_DOWNLOAD_TIMEOUT_MS`.
- **Limites de validação:** `MAX_TEXT_LENGTH`, `MAX_CAPTION_LENGTH`, `MAX_BATCH_SIZE`, `MAX_WEBHOOK_URL_LENGTH`.
- **Rate limit / SSE / cache:** `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `SSE_TOKEN_TTL_MS`, `ON_WHATSAPP_CACHE_TTL_MS`, `CONTACTS_CACHE_TTL_MS`.
- **Logs / boot / botões:** `LOG_LEVEL`, `AUTO_START_SESSIONS`, `BUTTON_DEFAULT_MODE`, `DIRECTORY_TTL_DAYS`.

Consulte a lista completa e comentada em [`.env.example`](.env.example).

</details>

---

## Arquitetura & Segurança

```mermaid
flowchart LR
  C[Cliente / Painel] --> A[app.js]
  A --> G[Gate único apiKeyAuth]
  G --> R[routes / evolutionRoutes]
  R --> S[services]
  S --> W[whatsapp]
  W --> DB[(SQLite WAL)]
  W --> Q[Webhook Queue / Outbox]
```

### Garantias de segurança e estabilidade

- **Fail-closed:** em produção, a ausência de `API_KEYS` ou configuração insegura impede o boot.
- **API key escopada por sessão:** suporte a chaves globais e chaves restritas a sessões específicas (`x-api-key` ou `apikey`).
- **Validação em 3 camadas de `sessionId`:** normalização, regex estrita e proteção contra path traversal.
- **Anti-SSRF:** bloqueio de endereços privados/loopback em webhooks e downloads externos, com allowlist opcional.
- **Rate limit e cabeçalhos seguros:** Helmet seletivo, limitação por IP/rota e SSE autenticado com token efêmero de uso único.
- **Operação resiliente:** SQLite em modo WAL, graceful shutdown ordenado e endpoints de observabilidade `/health`, `/ready` e `/api/metrics`.

### Árvore de `src/` (**98 módulos**)

```text
src/
├── apiKeyAuth.js
├── app.js
├── directoryDisplayName.js
├── directoryPhone.js
├── directorySanitizer.js
├── evolutionRoutes.js
├── globalDirectory.js
├── globalDirectoryCleanup.js
├── globalDirectoryLidMap.js
├── globalDirectorySchema.js
├── globalDirectorySessionRepo.js
├── routes.js
├── server.js
├── sqliteAuthState.js
├── whatsapp.js
├── evolution/ (13 módulos)
│   ├── chats.js
│   ├── findContactsHelper.js
│   ├── findMessages.js
│   ├── groups.js
│   ├── instances.js
│   ├── labels.js
│   ├── messageExtras.js
│   ├── messages.js
│   ├── sendButtons.js
│   ├── shared.js
│   ├── statuses.js
│   ├── valueRoutes.js
│   └── webhooks.js
├── http/ (18 módulos)
│   ├── buttons.js
│   ├── cors.js
│   ├── jid.js
│   ├── messagePreview.js
│   ├── metrics.js
│   ├── middlewares.js
│   ├── mounts.js
│   ├── rateLimit.js
│   ├── requestContext.js
│   ├── securityHeaders.js
│   ├── sessionUrlGuard.js
│   ├── shutdown.js
│   ├── sseClients.js
│   ├── sseTokens.js
│   ├── uploads.js
│   ├── validation.js
│   ├── validationLimits.js
│   └── validationValues.js
├── routes/ (15 módulos)
│   ├── catalog.js
│   ├── chats.js
│   ├── chatsSaveDevice.js
│   ├── directory.js
│   ├── groups.js
│   ├── health.js
│   ├── labels.js
│   ├── messages.js
│   ├── messagesButtons.js
│   ├── messagesExtras.js
│   ├── presence.js
│   ├── sessions.js
│   ├── sse.js
│   ├── statuses.js
│   └── valueRoutes.js
├── services/ (5 módulos)
│   ├── contacts.js
│   ├── context.js
│   ├── messaging.js
│   ├── messagingMedia.js
│   └── presence.js
├── utils/ (9 módulos)
│   ├── atomicWrite.js
│   ├── dataDir.js
│   ├── logger.js
│   ├── memoryCache.js
│   ├── onWhatsAppCache.js
│   ├── sessionId.js
│   ├── sqlite.js
│   ├── ssrf.js
│   └── uploadCleanup.js
└── whatsapp/ (23 módulos)
    ├── connection.js
    ├── connectionHandler.js
    ├── contactCapture.js
    ├── contacts.js
    ├── contactsBatch.js
    ├── contactsIndexCache.js
    ├── deliveryAck.js
    ├── identities.js
    ├── lifecycle.js
    ├── messages.js
    ├── persistence.js
    ├── profileStatus.js
    ├── sessionApiKeys.js
    ├── state.js
    ├── statusOperations.js
    ├── statuses.js
    ├── store.js
    ├── storeIndex.js
    ├── webhookOutbox.js
    ├── webhookQueue.js
    ├── webhookQueueHelpers.js
    ├── webhookQueueMetrics.js
    └── webhooks.js
```

---

## Referência Rápida de Endpoints

| Superfície | Prefixo | Rotas | Exemplos |
| --- | --- | ---: | --- |
| **API Nativa** | `/api/:sessionId/...` | **78** | `start`, `qr`, `status`, `messages/text`, `messages/buttons`, `chats`, `groups`, `labels`, `directory`, `webhook`, `sse` |
| **Evolution API v2** | `/` ou `/api/...` | **46** | `/instance/create`, `/message/sendText/:instance`, `/chat/findMessages/:instance`, `/group/fetchAllGroups/:instance` |
| **Observabilidade** | `/` | — | `GET /health`, `GET /ready`, `GET /api/metrics` |

A especificação detalhada está em [`API.md`](API.md) e na interface interativa em `/docs`.

---

## Produção (PM2 & Docker)

### PM2

O arquivo `ecosystem.config.js` já vem configurado para instância única segura com estado em memória:

- `exec_mode: 'fork'`
- `instances: 1`
- `max_memory_restart: '1G'`
- `kill_timeout: 15000`

```bash
pm2 start ecosystem.config.js
```

### Docker

O `Dockerfile` usa build multi-stage baseado em `node:20-alpine`, executa com usuário não-root `node`, persiste dados em `/data` e `/data/uploads` e define `HEALTHCHECK` apontando para `/ready`. O `docker-compose.yml` expõe a porta `3000` e monta o volume de dados.

Guias adicionais:

- [`docs/OPERACAO_SERVIDOR.md`](docs/OPERACAO_SERVIDOR.md)
- [`docs/AGENDA_GLOBAL.md`](docs/AGENDA_GLOBAL.md)
- [`docs/ai/SYSTEM_MAP.md`](docs/ai/SYSTEM_MAP.md)

---

## Testes e Qualidade

| Comando | Descrição |
| --- | --- |
| `npm run ci` | Executa o pipeline completo de verificação (lint, check, ciclos, testes e contrato). |
| `npm test` | Roda `node --test tests/*.test.js tests/directory/*.test.js` (**371 testes**). |
| `npm run test:contract` | Valida o contrato público (**78 rotas nativas + 46 Evolution + 42 exports**). |
| `npm run check` | Verificação de sintaxe dos módulos do projeto. |
| `npm run check:cycles` | Verifica ausência de dependências circulares (**98 módulos**). |
| `npm run lint` | Executa análise estática de código. |
| `npm audit` | Auditoria de vulnerabilidades nas dependências. |

---

## Limitações Conhecidas

- **Instância única:** o estado das sessões Baileys e caches em memória é mantido por processo (`instances: 1`). Não há cluster horizontal nativo.
- **Fila de webhooks em memória por padrão:** se `WEBHOOK_OUTBOX_ENABLED=false`, entregas pendentes são perdidas em caso de reinício abrupto do processo.
- **Eventos próprios:** o serviço despacha webhooks diretamente via HTTP, sem broker externo embutido (como RabbitMQ ou Kafka).

---

## Comunidade, Segurança, Licença & Aviso Legal

- **Contribuições:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Código de Conduta:** [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- **Segurança:** [`SECURITY.md`](SECURITY.md)
- **Histórico de Mudanças:** [`CHANGELOG.md`](CHANGELOG.md)
- **Licença:** [`LICENSE`](LICENSE) (**MIT**)

> **Aviso Legal:** este é um projeto open-source independente e **não** é afiliado, associado, autorizado, endossado ou de qualquer forma oficialmente conectado ao WhatsApp ou à Meta Platforms, Inc. O uso deve respeitar os Termos de Serviço da plataforma e a legislação aplicável (incluindo LGPD/GDPR).
