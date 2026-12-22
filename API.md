# Baileys WhatsApp API — Documentação Completa

API REST em Node.js baseada em [`@whiskeysockets/baileys`](https://github.com/WhiskeySockets/Baileys), com:

- **Camada nativa Baileys** em `/api/:sessionId/...` — controle total de sessões, mensagens, mídias, botões, labels, catálogo e status.
- **Camada de compatibilidade Evolution API v2** (rotas como `/instance/...`, `/message/...`, `/chat/...`, `/group/...`, `/label/...`, `/webhook/...`), atendidas **com ou sem** o prefixo `/api`.
- **Multi-sessão** com webhooks e configurações individuais por instância.
- **Proteção anti-bloqueio** para botões Pix / 2FA (`cta_copy`) com monitoramento de entrega e fallback automático.

> Base URL padrão: `http://localhost:3000` (configurável via `PORT`).

---

## Índice

1. [Convenções e autenticação](#1-convenções-e-autenticação)
2. [Variáveis de ambiente](#2-variáveis-de-ambiente)
3. [Modelos de dados comuns](#3-modelos-de-dados-comuns)
4. [Health & Documentação](#4-health--documentação)
5. [Sessões / Instâncias (nativo)](#5-sessões--instâncias-nativo)
6. [Webhooks (nativo)](#6-webhooks-nativo)
7. [Configuração de botões e status online (nativo)](#7-configuração-de-botões-e-status-online-nativo)
8. [Mensagens e Mídias (nativo)](#8-mensagens-e-mídias-nativo)
9. [Presença, Leitura e Localização (nativo)](#9-presença-leitura-e-localização-nativo)
10. [Contatos e Perfil (nativo)](#10-contatos-e-perfil-nativo)
11. [Chats e Histórico (nativo)](#11-chats-e-histórico-nativo)
12. [Grupos (nativo)](#12-grupos-nativo)
13. [Labels / Etiquetas (nativo)](#13-labels--etiquetas-nativo)
14. [Catálogo (nativo)](#14-catálogo-nativo)
15. [Status / Stories (nativo)](#15-status--stories-nativo)
16. [Status do Perfil / Recado (nativo)](#16-status-do-perfil--recado-nativo)
17. [Diretório Global / CRM (nativo)](#17-diretório-global--crm-nativo)
18. [SSE — Hub de atendimento em tempo real (nativo)](#18-sse--hub-de-atendimento-em-tempo-real-nativo)
19. [Camada de compatibilidade Evolution API v2](#19-camada-de-compatibilidade-evolution-api-v2)
20. [Eventos de webhook disparados](#20-eventos-de-webhook-disparados)
21. [Códigos de erro](#21-códigos-de-erro)

---

## 1. Convenções e autenticação

### Autenticação por API Key (opcional)

- Se **nenhuma** chave admin estiver configurada (`API_KEYS` / `API_KEY`), a API roda **aberta** em desenvolvimento/teste (em `NODE_ENV=production` é fail-closed: HTTP 503).
- Se houver chave(s) admin, todas as rotas (exceto `/health`, `/ready` e `/docs`) passam a exigir a chave.
- **API key por sessão (P3-3C)**: é possível definir um campo `apiKey` por sessão em `session_settings.json`. Essa chave é aceita **estritamente** nas rotas pertencentes à própria `:sessionId`/`:instance` (rotas globais/admin como `/api/sessions`, `/instance/create` ou `/api/metrics` exigem a chave admin).
- A chave é aceita em qualquer um dos cabeçalhos:
  - `x-api-key: <chave>`
  - `apikey: <chave>`
  - `Authorization: Bearer <chave>`

Respostas de erro de autenticação:

| Código | Corpo |
|--------|-------|
| `401` | `{ "success": false, "error": "API key ausente. Envie em x-api-key ou Authorization: Bearer." }` |
| `401` | `{ "success": false, "error": "API key inválida." }` |
| `503` | `{ "success": false, "error": "API key não configurada no servidor..." }` (produção sem `API_KEY`/`API_KEYS`) |

### Convenções gerais

- Corpo das requisições: `application/json` (limite padrão `25mb`, configurável por `JSON_BODY_LIMIT`).
- Uploads de arquivo (multer) usam `multipart/form-data` no campo `file`.
- Números podem ser passados "limpos" (ex.: `5511999999999`) ou como JID (`5511999999999@s.whatsapp.net`). O backend resolve e corrige o JID via `onWhatsApp()` (trata números brasileiros com/sem o 9º dígito).
- Mídias aceitam **URL**, **base64** ou **arquivo** (upload) conforme o endpoint.
- A maioria das rotas de negócio exige a sessão **conectada**; caso contrário retorna `503`.

---

## 2. Variáveis de ambiente

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `PORT` | `3000` | Porta HTTP da API e do dashboard |
| `BAILEYS_DATA_DIR` | raiz do projeto (no Docker: `/data`) | Diretório base de persistência dos bancos SQLite e arquivos JSON |
| `WEBHOOK_FALLBACK_ENABLED` | `false` | Habilita URL de webhook global de fallback para sessões sem webhook próprio |
| `WEBHOOK_FALLBACK_URL` | `http://localhost:8000/api/whatsapp/webhook` | URL global de fallback |
| `WEBHOOK_SECRET` | — | Secret global de assinatura do webhook (opcional) |
| `WEBHOOK_SECRET_MODE` | `simple` | `simple` (secret literal no header) ou `hmac` (HMAC-SHA256 hex do corpo) |
| `WEBHOOK_SECRET_HEADER` | `x-webhook-secret` | Nome do header que carrega a assinatura |
| `API_KEYS` / `API_KEY` | — | Chave(s) de API separadas por vírgula. Vazio = aberto |
| `BUTTONS_MODE` | `smart_fallback` | Modo global padrão de botões (`smart_fallback`, `dual`, `text_only`, `button_only`) |
| `BUTTONS_FALLBACK_TIMEOUT_MS` | `12000` | Timeout para aguardar 2º check antes do fallback |
| `WEBHOOK_OUTBOX_ENABLED` | `false` | Habilita outbox/DLQ persistente de webhooks em SQLite WAL (`webhook_outbox.db`) |
| `WEBHOOK_OUTBOX_DB` | `webhook_outbox.db` | Caminho do arquivo SQLite do outbox/DLQ de webhooks |
| `WEBHOOK_OUTBOX_MAX_ATTEMPTS` | `5` | Tentativas máximas antes de mover o evento para `webhook_outbox_dlq` |
| `PUSHNAME_INDEX_MAX_ENTRIES` | `50000` | Cap do índice em memória `jid -> pushName` |
| `PUSHNAME_CACHE_TTL_MS` | `30000` | TTL do cache curto de `pushName` por sessão |
| `PUSHNAME_CACHE_MAX_SESSIONS` | `500` | Cap de sessões no cache curto de `pushName` (LRU) |

Webhooks por sessão são persistidos em `webhooks.json`; preferências de sessão (online/botões) em `session_settings.json`.

---

## 3. Modelos de dados comuns

### Botões interativos

Cada item de `buttons[]`:

| `type` | Campos adicionais | Ação no WhatsApp |
|--------|-------------------|------------------|
| `copy` | `code` | Copia código Pix / 2FA (`cta_copy`) |
| `quick_reply` | `id` (opcional) | Resposta rápida de volta ao chat/webhook |
| `url` | `url` | Abre link externo (`cta_url`) |
| `call` | `phone` | Inicia chamada telefônica (`cta_call`) |

### Modos de proteção de botões (`protectionMode`)

| Modo | Comportamento |
|------|---------------|
| `smart_fallback` (padrão) | Envia o botão e monitora `messages.update`/`message-receipt.update`. Se o 2º check (`status >= 3`) não chegar em `fallbackTimeoutMs`, envia texto + código puro isolado |
| `dual` | Envia o botão e, após 600 ms, envia o código puro em balão separado |
| `text_only` | Ignora o botão; envia texto formatado + código puro em balão isolado |
| `button_only` | Envia exclusivamente o botão nativo |

### Status da sessão (`getStatus`)

`connected`, `qr_ready`, `connecting`, `disconnected`, `not_found`.

---

## 4. Health & Documentação

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/health` | Health check / liveness (sempre aberto; retorna 503 `shutting_down` no desligamento) |
| `GET` | `/ready` | Readiness check (sempre aberto; valida shutdown, `UPLOADS_DIR` e SQLite — 200 `ready` ou 503 `not_ready`) |
| `GET` | `/docs` | Documentação RESTful interativa (`public/docs.html`) |
| `GET` | `/api/metrics` | Snapshot de observabilidade autenticado (uptime, memória, sessões, SSE, webhooks, uploads) |

**`GET /health`** → `200`
```json
{ "success": true, "status": "ok", "apiKeyRequired": false }
```

---

## 5. Sessões / Instâncias (nativo)

Prefixo: `/api`

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/sessions` | Lista todas as sessões |
| `POST` | `/api/:sessionId/start` | Inicia/reinicia uma sessão |
| `GET` | `/api/:sessionId/status` | Status da sessão |
| `GET` | `/api/:sessionId/qr` | QR Code em Base64 |
| `POST` | `/api/:sessionId/logout` | Desconecta o dispositivo (requer conexão) |
| `DELETE` | `/api/:sessionId/session` | Apaga a sessão totalmente (reset) |

### `GET /api/sessions`
**Resposta**
```json
{ "success": true, "sessions": [ { "sessionId": "minha_instancia", "name": "...", "phone": "...", "status": "connected" } ] }
```

### `POST /api/:sessionId/start`
**Resposta**
```json
{ "success": true, "message": "Sessão minha_instancia iniciada." }
```

### `GET /api/:sessionId/status`
```json
{ "success": true, "status": "connected" }
```

### `GET /api/:sessionId/qr`
```json
{ "success": true, "qrCodeBase64": "data:image/png;base64,..." }
```
`404` se o QR ainda não está disponível ou já foi escaneado.

### `POST /api/:sessionId/logout`
```json
{ "success": true, "message": "Dispositivo desconectado com sucesso." }
```

### `DELETE /api/:sessionId/session`
```json
{ "success": true, "message": "Sessão apagada completamente. Reinicie para escanear." }
```

---

## 6. Webhooks (nativo)

Prefixo: `/api`

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/webhook` | Consulta webhook configurado |
| `POST` | `/api/:sessionId/webhook` | Configura webhook |
| `DELETE` | `/api/:sessionId/webhook` | Remove webhook |

### `GET /api/:sessionId/webhook`
```json
{ "success": true, "webhookUrl": "https://...", "hasSecret": true, "signMode": "simple" }
```

### `POST /api/:sessionId/webhook`
**Body**
```json
{ "url": "https://meudominio.com/api/webhook", "secret": "opcional", "signMode": "simple" }
```
**Resposta**
```json
{ "success": true, "message": "Webhook configurado com sucesso" }
```

### `DELETE /api/:sessionId/webhook`
```json
{ "success": true, "message": "Webhook removido com sucesso" }
```

---

## 7. Configuração de botões e status online (nativo)

Prefixo: `/api`

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/online-status` | Consulta `showOnline` |
| `PUT` | `/api/:sessionId/online-status` | Define `showOnline` |
| `GET` | `/api/:sessionId/button-settings` | Consulta modo de botões |
| `PUT` | `/api/:sessionId/button-settings` | Define modo de botões |

### `GET /api/:sessionId/online-status`
```json
{ "success": true, "showOnline": false }
```

### `PUT /api/:sessionId/online-status`
**Body**
```json
{ "showOnline": true }
```
**Resposta**
```json
{ "success": true, "showOnline": true, "message": "Status online atualizado com sucesso." }
```

### `GET /api/:sessionId/button-settings`
```json
{ "success": true, "mode": "smart_fallback", "fallbackTimeoutMs": 12000 }
```

### `PUT /api/:sessionId/button-settings`
**Body**
```json
{ "mode": "smart_fallback", "fallbackTimeoutMs": 12000 }
```
`fallbackTimeoutMs` é limitado ao intervalo `3000–60000`. Modos válidos: `smart_fallback`, `dual`, `text_only`, `button_only`.
**Resposta**
```json
{ "success": true, "mode": "smart_fallback", "fallbackTimeoutMs": 12000, "message": "Configuração de proteção de botões salva com sucesso." }
```

---

## 8. Mensagens e Mídias (nativo)

Prefixo: `/api`. Todas exigem conexão.

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/api/:sessionId/messages/text` | Envia texto |
| `POST` | `/api/:sessionId/messages/media` | Envia mídia (upload/base64) |
| `POST` | `/api/:sessionId/messages/buttons` | Envia botões interativos |
| `POST` | `/api/:sessionId/messages/copy` | Atalho Pix / 2FA (`copy`) |
| `POST` | `/api/:sessionId/messages/location` | Envia localização |
| `POST` | `/api/:sessionId/messages/poll` | Envia enquete |
| `POST` | `/api/:sessionId/messages/contact` | Envia vCard |
| `POST` | `/api/:sessionId/messages/react` | Reage a mensagem (aceita `@lid`) |
| `POST` | `/api/:sessionId/messages/read` | Marca mensagem como lida (aceita `@lid`) |
| `POST` | `/api/:sessionId/messages/edit` | Edita mensagem enviada |
| `POST` | `/api/:sessionId/messages/delete` | Apaga mensagem para todos |
| `POST` | `/api/:sessionId/messages/poll-votes` | Agrega votos de enquete |
| `POST` | `/api/:sessionId/messages/sticker` | Envia sticker (URL anti-SSRF ou base64) |
| `POST` | `/api/:sessionId/messages/ptv` | Envia vídeo redondo / PTV (URL anti-SSRF ou base64) |
| `GET` | `/api/:sessionId/messages/download-media/:messageId` | Baixa mídia em base64 |

### `POST /api/:sessionId/messages/text`
**Body**
```json
{ "number": "5511999999999", "message": "Olá!", "quotedId": "opcional", "typingDelay": 2000 }
```
- `typingDelay` (ms): simula "digitando" antes de enviar (15000 max efetivo).
- `quotedId`: cita a mensagem, se encontrada no store.

**Resposta**
```json
{ "success": true, "resolvedJid": "5511999999999@s.whatsapp.net", "result": { "key": { "id": "..." } } }
```
`422` se o número não existir no WhatsApp.

### `POST /api/:sessionId/messages/media`
`multipart/form-data` (campo `file`) **ou** JSON com `base64`.
**Campos**: `number`, `caption`, `type` (`image`|`video`|`audio`|`document`), `quotedId`, `ptt`, `base64`, `mimetype`, `fileName`.
**Resposta**
```json
{ "success": true, "result": { "key": { "id": "..." } } }
```

### `POST /api/:sessionId/messages/buttons`
**Body**
```json
{
  "number": "5511999999999",
  "title": "Código de Verificação (2FA)",
  "body": "Seu código é *849201*.",
  "footer": "Minha Empresa",
  "protectionMode": "smart_fallback",
  "fallbackTimeoutMs": 12000,
  "buttons": [
    { "type": "copy", "text": "Copiar Código 2FA", "code": "849201" }
  ]
}
```
Se `buttons` for omitido, envia dois botões de resposta rápida padrão (`Sim`/`Não`).
**Resposta**
```json
{ "success": true, "modeUsed": "smart_fallback", "fallbackTimeoutMs": 12000, "messageId": "...", "resolvedJid": "...", "buttonsCount": 1 }
```
Para `text_only` a resposta inclui `fallbackMessageIds`.

### `POST /api/:sessionId/messages/copy`
**Body**
```json
{
  "number": "5511999999999",
  "title": "Fatura • Pix",
  "body": "Use o botão para copiar o Pix.",
  "footer": "Pagamento automático",
  "buttonText": "Copiar Chave Pix",
  "code": "00020126...",
  "protectionMode": "smart_fallback"
}
```

### `POST /api/:sessionId/messages/location`
**Body**
```json
{ "number": "5511999999999", "lat": -15.79, "lng": -47.88, "name": "Escritório", "address": "Brasília - DF" }
```

### `POST /api/:sessionId/messages/poll`
**Body**
```json
{ "number": "5511999999999", "name": "Melhor dia?", "values": ["Seg", "Qua", "Sex"], "selectableCount": 1 }
```
`values` exige no mínimo 2 opções.

### `POST /api/:sessionId/messages/contact`
**Body**
```json
{ "number": "5511999999999", "contactName": "Fulano", "contactPhone": "5511999999999", "organization": "Empresa", "email": "fulano@empresa.com", "url": "https://empresa.com" }
```
`organization`, `email` e `url` são opcionais (saneados contra injeção de linha no vCard).

### `POST /api/:sessionId/messages/react`
**Body**
```json
{ "number": "5511999999999", "messageId": "3EB0...", "emoji": "👍" }
```
Aceita número limpo ou JID completo (incluindo `@lid`).

### `POST /api/:sessionId/messages/read`
**Body**
```json
{ "number": "5511999999999", "messageId": "3EB0..." }
```
Aceita número limpo ou JID completo (incluindo `@lid`).
**Resposta**: `{ "success": true }`

### `POST /api/:sessionId/messages/edit`
**Body**
```json
{ "number": "5511999999999", "messageId": "3EB0...", "text": "Texto editado" }
```
**Resposta**: `{ "success": true, "result": { ... } }`

### `POST /api/:sessionId/messages/delete`
**Body**
```json
{ "number": "5511999999999", "messageId": "3EB0..." }
```
**Resposta**: `{ "success": true, "result": { ... } }`

### `POST /api/:sessionId/messages/poll-votes`
**Body**
```json
{ "number": "5511999999999", "messageId": "3EB0..." }
```
A mensagem da enquete precisa existir no cache/store da sessão (senão `404`).
**Resposta**: `{ "success": true, "votes": [ ... ] }`

### `POST /api/:sessionId/messages/sticker`
**Body** (rate limit `bulk`)
```json
{ "number": "5511999999999", "media": "https://exemplo.com/sticker.webp" }
```
Aceita `media` ou `base64` (URL `http(s)` passa por validação anti-SSRF estrita).
**Resposta**: `{ "success": true, "resolvedJid": "...", "result": { ... } }`

### `POST /api/:sessionId/messages/ptv`
**Body** (rate limit `bulk`)
```json
{ "number": "5511999999999", "media": "https://exemplo.com/recado.mp4" }
```
Envia vídeo redondo (PTV). Aceita `media` ou `base64` (URL `http(s)` com anti-SSRF estrito).
**Resposta**: `{ "success": true, "resolvedJid": "...", "result": { ... } }`

### `GET /api/:sessionId/messages/download-media/:messageId`
**Resposta**
```json
{ "success": true, "base64": "...", "mimetype": "image/jpeg", "fileName": null }
```

---

## 9. Presença, Leitura e Localização (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/api/:sessionId/presence` | Simula presença (`composing`/`recording`) |
| `GET` | `/api/:sessionId/check-number` | Verifica se número existe |

### `POST /api/:sessionId/presence`
**Body**
```json
{ "number": "5511999999999", "action": "composing", "duration": 3000, "wait": true }
```
- `action`: `composing` (digitando) ou `recording` (gravando).
- `duration` (ms): tempo até enviar `paused`.
- `wait`: se `true`, a requisição aguarda o `duration`.

**Resposta**
```json
{ "success": true, "action": "composing", "durationMs": 3000, "elapsedMs": 3004 }
```

### `GET /api/:sessionId/check-number?number=5511999999999`
```json
{ "success": true, "exists": true, "number": "5511999999999", "jid": "5511999999999@s.whatsapp.net" }
```

---

## 10. Contatos e Perfil (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/profile/:phone` | Perfil completo (nome, foto, status, LID) |
| `GET` | `/api/:sessionId/contacts` | Lista/filtra contatos |
| `POST` | `/api/:sessionId/contacts/update` | Atualiza nome local |
| `POST` | `/api/:sessionId/contacts/sync` | Ressincroniza contatos |
| `POST` | `/api/:sessionId/contacts/save-device` | Salva contato na agenda do aparelho |

### `GET /api/:sessionId/profile/:phone`
```json
{
  "exists": true,
  "jid": "5511999999999@s.whatsapp.net",
  "number": "5511999999999",
  "name": "Nome",
  "pushName": "Push",
  "pushname": "Push",
  "crmName": "Cliente CRM",
  "crmContext": {},
  "verifiedName": null,
  "status": "Recado",
  "profilePicUrl": "https://...",
  "lid": "123@lid",
  "isBusiness": false
}
```

### `GET /api/:sessionId/contacts`
**Query params** (opcionais): `search`, `query`, `number`, `name`, `limit`, `offset` (paginação opcional).
**Resposta**
```json
{
  "success": true,
  "count": 1,
  "contacts": [
    { "id": "5511999999999@s.whatsapp.net", "number": "5511999999999", "name": "Nome", "pushName": "Push", "pushname": "Push", "crmName": null, "verifiedName": null, "lid": null, "isMyContact": true }
  ]
}
```

### `POST /api/:sessionId/contacts/update`
**Body**
```json
{ "number": "5511999999999", "name": "Nome", "pushName": "opcional" }
```
**Resposta**: `{ "success": true, "contact": { ... } }`

### `POST /api/:sessionId/contacts/sync`
```json
{ "success": true, "result": { ... } }
```

### `POST /api/:sessionId/contacts/save-device`
**Body**
```json
{ "phone": "5511999999999", "name": "Nome" }
```

---

## 11. Chats e Histórico (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/chats` | Lista chats com último preview |
| `POST` | `/api/:sessionId/chats/mark-unread` | Marca chat como não lido |
| `POST` | `/api/:sessionId/chats/fetch-history` | Solicita histórico sob demanda |

### `GET /api/:sessionId/chats`
**Query params** (opcionais): `limit`, `offset` (paginação opcional).
```json
{
  "success": true,
  "chats": [
    { "id": "5511999999999@s.whatsapp.net", "name": "Nome", "last_message": "Olá", "timestamp": 1700000000, "from_me": false, "pushname": "Push" }
  ]
}
```

### `POST /api/:sessionId/chats/mark-unread`
**Body**
```json
{ "number": "5511999999999" }
```
Também aceita `chat`. **Resposta**: `{ "success": true, "jid": "..." }`

### `POST /api/:sessionId/chats/fetch-history`
**Body**
```json
{ "jid": "5511999999999@s.whatsapp.net", "count": 50 }
```

---

## 12. Grupos (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/groups` | Lista grupos |
| `GET` | `/api/:sessionId/groups/:groupJid` | Metadados do grupo |
| `GET` | `/api/:sessionId/groups/:groupJid/participants` | Participantes |
| `POST` | `/api/:sessionId/groups/create` | Cria grupo |
| `POST` | `/api/:sessionId/groups/:groupJid/participants` | add/remove/promote/demote |

### `GET /api/:sessionId/groups`
**Query params** (opcionais): `limit`, `offset` (paginação opcional).
```json
{ "success": true, "groups": [ { "id": "1203...@g.us", "name": "Grupo", "subject": "Grupo", "owner": "...", "creation": 1700000000, "size": 5, "participants": [] } ] }
```

### `GET /api/:sessionId/groups/:groupJid`
```json
{ "success": true, "metadata": { ... }, "pictureUrl": "https://...", "inviteCode": "https://chat.whatsapp.com/XXXX" }
```

### `GET /api/:sessionId/groups/:groupJid/participants`
```json
{ "success": true, "participants": [ { "id": "...", "phoneNumber": "...", "admin": null } ] }
```

### `POST /api/:sessionId/groups/create`
**Body**
```json
{ "subject": "Novo Grupo", "participants": ["5511999999999", "5511999999999"] }
```

### `POST /api/:sessionId/groups/:groupJid/participants`
**Body**
```json
{ "action": "add", "participants": ["5561999999999"] }
```
`action`: `add`, `remove`, `promote`, `demote`.

---

## 13. Labels / Etiquetas (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/:sessionId/labels` | Lista etiquetas |
| `POST` | `/api/:sessionId/labels/create` | Cria etiqueta |
| `DELETE` | `/api/:sessionId/labels/:labelId` | Exclui etiqueta |
| `POST` | `/api/:sessionId/labels/chat/add` | Adiciona etiqueta ao chat |
| `POST` | `/api/:sessionId/labels/chat/remove` | Remove etiqueta do chat |
| `POST` | `/api/:sessionId/labels/message/add` | Adiciona etiqueta à mensagem |
| `POST` | `/api/:sessionId/labels/message/remove` | Remove etiqueta da mensagem |

### `GET /api/:sessionId/labels`
```json
{ "success": true, "labels": [ { "id": "1", "name": "Cliente VIP", "color": 5 } ] }
```

### `POST /api/:sessionId/labels/create`
**Body**
```json
{ "name": "Cliente VIP", "color": 5, "id": "opcional" }
```
**Resposta**
```json
{ "success": true, "message": "Etiqueta criada com sucesso!", "label": { "id": "1", "name": "Cliente VIP", "color": 5 } }
```

### `DELETE /api/:sessionId/labels/:labelId`
```json
{ "success": true, "message": "Etiqueta 1 removida com sucesso!" }
```

### `POST /api/:sessionId/labels/chat/add` | `.../chat/remove`
**Body**: `{ "number": "5511999999999", "labelId": "1" }` → `{ "success": true }`

### `POST /api/:sessionId/labels/message/add` | `.../message/remove`
**Body**: `{ "number": "5511999999999", "messageId": "3EB0...", "labelId": "1" }` → `{ "success": true }`

---

## 14. Catálogo (nativo)

WhatsApp Business — catálogo, coleções e produtos.

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/api/:sessionId/catalog` | Consulta catálogo |
| `POST` | `/api/:sessionId/collections` | Consulta coleções |
| `POST` | `/api/:sessionId/product-create` | Cria produto |
| `POST` | `/api/:sessionId/product-update` | Atualiza produto |
| `POST` | `/api/:sessionId/product-delete` | Exclui produto(s) |

### `POST /api/:sessionId/catalog`
**Body**: `{ "number": "5511999999999", "limit": 10 }` (sem `number` usa o próprio número da sessão)

### `POST /api/:sessionId/collections`
**Body**: `{ "number": "5511999999999", "limit": 20 }`

### `POST /api/:sessionId/product-create`
**Body**
```json
{
  "name": "Produto",
  "description": "Descrição",
  "price": 1990,
  "currency": "BRL",
  "originCountryCode": "BR",
  "images": [ { "url": "https://..." } ],
  "retailerId": "SKU123",
  "url": "https://...",
  "isHidden": false
}
```
Obrigatórios: `name`, `price`, `currency`.

### `POST /api/:sessionId/product-update`
**Body**: `{ "productId": "123", "product": { "name": "Novo nome" } }`

### `POST /api/:sessionId/product-delete`
**Body**: `{ "productId": "123" }` ou `{ "productId": ["123", "456"] }`

---

## 15. Status / Stories (nativo)

Prefixo: `/api`. Publica/lê stories em `status@broadcast`.

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/api/:sessionId/status/text` | Publica status de texto |
| `POST` | `/api/:sessionId/status/media` | Publica status de mídia (upload) |
| `POST` | `/api/:sessionId/status/send` | Publica status (texto ou mídia, unificado) |
| `POST` | `/api/:sessionId/status/delete` | Apaga status por `messageId` |
| `DELETE` | `/api/:sessionId/status/:messageId` | Apaga status |
| `GET` | `/api/:sessionId/status/list` | Lista status |
| `POST` | `/api/:sessionId/status/read` | Marca status como visualizado |
| `POST` | `/api/:sessionId/status/react` | Reage a status |
| `GET` | `/api/:sessionId/status/privacy` | Consulta privacidade |
| `PUT`/`POST` | `/api/:sessionId/status/privacy` | Atualiza privacidade |

### `POST /api/:sessionId/status/text`
**Body**
```json
{ "text": "Meu status", "backgroundColor": "#315575", "font": 0, "statusJidList": ["5561..."], "allContacts": true }
```
**Resposta**
```json
{ "success": true, "messageId": "...", "recipientsCount": 10, "result": { ... } }
```

### `POST /api/:sessionId/status/media`
`multipart/form-data` (`file`) ou JSON com `base64`/`url`.
**Campos**: `type` (`image`|`video`|`audio`), `caption`, `backgroundColor`, `statusJidList`, `allContacts`.

### `POST /api/:sessionId/status/send`
Unifica texto e mídia. **Body**: `{ "type": "text", "text": "..." }` ou `{ "type": "image", "base64"/"url"/file, "caption": "..." }`.

### `POST /api/:sessionId/status/delete`
**Body**: `{ "messageId": "3EB0...", "statusJidList": [...], "allContacts": true }`

### `GET /api/:sessionId/status/list?participant=&fromMe=&limit=`
```json
{ "success": true, "count": 1, "statuses": [ { "id": "...", "participant": "...", "fromMe": true, "timestamp": 1700000000, "viewers": [] } ] }
```

### `POST /api/:sessionId/status/read`
**Body**: `{ "messageId": "...", "participant": "..." }` ou `{ "keys": [ { "id": "...", "participant": "..." } ] }`

### `POST /api/:sessionId/status/react`
**Body**: `{ "messageId": "...", "participant": "...", "emoji": "❤️" }`

### `GET /api/:sessionId/status/privacy`
### `PUT|POST /api/:sessionId/status/privacy`
**Body**: `{ "value": "all" | "contacts" | "contact_blacklist" | "none" }`

---

## 16. Status do Perfil / Recado (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST`/`PUT` | `/api/:sessionId/profile/status` | Atualiza o recado do perfil |
| `GET` | `/api/:sessionId/profile/status?phone=...` | Consulta recado |
| `GET` | `/api/:sessionId/profile/status/:phone` | Consulta recado por número |
| `POST` | `/api/:sessionId/profile/status/fetch` | Consulta recado (body) |

### `POST /api/:sessionId/profile/status`
**Body**: `{ "status": "Meu recado" }`

### `GET /api/:sessionId/profile/status/:phone` → recado do número informado.

### `POST /api/:sessionId/profile/status/fetch`
**Body**: `{ "phone": "5561...", "number": "opcional", "numbers": ["..."] }`

---

## 17. Diretório Global / CRM (nativo)

Diretório unificado de identidades (LID ↔ PN, nomes CRM, push names) persistido em `global_directory.db`.
É um **cache compartilhado por todas as sessões** — um nome gravado por uma sessão pode ser visto pelas outras.

### Tabela `identities` (colunas)

| Coluna | Tipo | Descrição |
|--------|------|-----------|
| `phone_e164` | TEXT PK | Telefone apenas dígitos |
| `addressbook_name` | TEXT | Nome da agenda do aparelho WhatsApp |
| `push_name` | TEXT | pushName do contato |
| `crm_name` | TEXT | Nome do CRM |
| `verified_name` | TEXT | Nome verificado (Business) |
| `lid` | TEXT | Linked ID |
| `jid` | TEXT | JID completo (`5561...@s.whatsapp.net`) |
| `is_business` | INTEGER | 0 ou 1 |
| `updated_at` | INTEGER | Timestamp da última atualização |
| `source_session` | TEXT | **P3-3:** sessão que gravou (ex: `sessao_a`) |
| `source_type` | TEXT | **P3-3:** `agenda` \| `vcard` \| `message` \| `manual` |
| `expires_at` | INTEGER | **P3-3:** expiração TTL (null = sem expiração) |

### Prioridade de leitura do `name` (P3-3)

Ao consultar `GET /api/:sessionId/profile/:phone` ou `GET /api/:sessionId/group-members?groupId=...`, a ordem de resolução do nome é:

```
sessionContact?.name || sessionContact?.notify || dir?.name || null
```

Onde `sessionContact` é a agenda local da sessão e `dir` é o registro no diretório global. Isso evita que um nome antigo do global sobrescreva o dado real da sessão.

### TTL por fonte de gravação (P3-3)

| Fonte | source_type | TTL |
|-------|-------------|-----|
| Agenda do aparelho | `agenda` | 30 dias |
| vCard recebido | `vcard` | 7 dias |
| pushName de mensagem | `message` | 30 dias |
| Salvamento manual | `manual` | Sem expiração |

### Regras de sobrescrita (P3-3)

- Se o registro **não tem** `source_session` (órfano), qualquer sessão pode sobrescrever.
- Se o registro já tem `source_session` diferente da atual, **não sobrescreve** `addressbook_name` (evita que sessão A apague o nome da sessão B).
- Se `source_session` for igual à atual, sobrescreve normalmente.

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/api/directory/sync-crm` | Sincroniza registros do CRM |
| `GET` | `/api/directory/stats` | Estatísticas do diretório |
| `GET` | `/api/directory/resolve/:query` | Resolve identidade por número/JID/LID |

### `POST /api/directory/sync-crm`
**Body**
```json
{ "records": [ { "phone": "5511999999999", "name": "Cliente", "crmName": "Cliente CRM", "crmContext": {} } ] }
```
**Resposta**
```json
{ "success": true, "synced": 1, "stats": { ... } }
```

### `GET /api/directory/stats`
```json
{ "success": true, "stats": { ... } }
```

### `GET /api/directory/resolve/:query`
```json
{ "success": true, "identity": { "jid": "...", "phone": "...", "name": "...", "crmName": "...", "lid": "..." } }
```

---

## 18. SSE — Hub de atendimento em tempo real (nativo)

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/api/atendimento-events/stream` | Conexão SSE (Server-Sent Events) |
| `POST` | `/api/atendimento-events/emit` | Publica evento para todos os clientes SSE |

### `GET /api/atendimento-events/stream`
Stream `text/event-stream`. Emite:
- `event: connected` ao conectar;
- `event: atendimento` para cada evento publicado;
- comentário `: heartbeat` a cada 25 s.

### `POST /api/atendimento-events/emit`
**Body**
```json
{ "event": "updated", "atendimento_id": 123, "session": "minha_instancia", "phone": "5561...", "payload": {} }
```
**Resposta**
```json
{ "success": true, "clients": 2 }
```

---

## 19. Camada de compatibilidade Evolution API v2

Estas rotas são atendidas **na raiz** (`/...`) e **com prefixo** (`/api/...`). Ex.: `GET /group/fetchAllGroups/:instance` ou `GET /api/group/fetchAllGroups/:instance`.

> Nas rotas abaixo, `:instance` equivale ao `sessionId`.

### 19.1 Instância / Sessões

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/instance/fetchInstances` | Lista instâncias |
| `POST` | `/instance/create` | Cria e conecta instância |
| `GET` | `/instance/connect/:instance` | Conecta e retorna QR |
| `GET` | `/instance/connectionState/:instance` | Estado da conexão |
| `DELETE` | `/instance/logout/:instance` | Desconecta |
| `DELETE` | `/instance/delete/:instance` | Remove instância |
| `PUT` | `/instance/update/:instance` | Atualiza `alwaysOnline` / botões |

#### `GET /instance/fetchInstances`
```json
[
  {
    "name": "minha_instancia",
    "instanceName": "minha_instancia",
    "token": "minha_instancia",
    "connectionStatus": "open",
    "ownerJid": "5561...@s.whatsapp.net",
    "profileName": "Nome",
    "profilePicUrl": null,
    "buttonMode": "smart_fallback",
    "alwaysOnline": false,
    "instance": { "instanceName": "...", "owner": "...", "profileName": "...", "profilePictureUrl": null, "state": "open", "status": "open" }
  }
]
```

#### `POST /instance/create`
**Body**
```json
{ "instanceName": "minha_instancia", "webhook": "https://..." | { "url": "..." }, "alwaysOnline": false, "showOnline": false }
```
**Resposta `201`**
```json
{ "instance": { "instanceName": "minha_instancia", "status": "created" }, "hash": { "apikey": "minha_instancia" } }
```

#### `GET /instance/connect/:instance`
```json
{ "base64": "data:image/png;base64,...", "qrcode": "data:image/png;base64,...", "instance": { "instanceName": "...", "state": "qrcode" } }
```
`state`: `open` | `qrcode` | `connecting`.

#### `GET /instance/connectionState/:instance`
```json
{ "instance": { "instanceName": "...", "state": "open" } }
```
`404` se a instância não existir.

#### `DELETE /instance/logout/:instance`
```json
{ "status": "SUCCESS", "message": "Desconectado com sucesso" }
```

#### `DELETE /instance/delete/:instance`
```json
{ "status": "SUCCESS", "message": "Instância removida com sucesso" }
```

#### `PUT /instance/update/:instance`
**Body**
```json
{ "alwaysOnline": true, "mode": "dual", "fallbackTimeoutMs": 10000 }
```
Aceita `alwaysOnline`/`showOnline` e `mode`/`protectionMode`/`fallbackTimeoutMs`.
**Resposta**
```json
{ "status": "SUCCESS", "message": "Configurações atualizadas", "alwaysOnline": true, "buttonSettings": { "mode": "dual", "fallbackTimeoutMs": 10000 } }
```

### 19.2 Webhook

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/webhook/find/:instance` | Consulta webhook |
| `POST` | `/webhook/set/:instance` | Configura webhook |

#### `GET /webhook/find/:instance`
```json
{ "enabled": true, "url": "https://...", "fallback": false, "webhook_by_events": false, "webhook_base64": false, "events": ["CONNECTION_UPDATE","MESSAGES_UPSERT","MESSAGES_UPDATE","SEND_MESSAGE","NEW_TOKEN"], "headers": {} }
```

#### `POST /webhook/set/:instance`
**Body** (aceita objeto direto ou aninhado em `webhook`)
```json
{ "webhook": { "enabled": true, "url": "https://...", "secret": "opcional", "events": ["MESSAGES_UPSERT"] } }
```
Se `enabled=false` ou sem `url`, o webhook é removido.

### 19.3 Mensagens

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/message/sendText/:instance` | Texto |
| `POST` | `/message/sendMedia/:instance` | Mídia (URL/base64) |
| `POST` | `/message/sendWhatsAppAudio/:instance` | Áudio PTT |
| `POST` | `/message/sendLocation/:instance` | Localização |
| `POST` | `/message/sendContact/:instance` | vCard |
| `POST` | `/message/sendPoll/:instance` | Enquete |
| `POST` | `/message/reaction/:instance` | Reação |
| `POST` | `/message/forwardMessage/:instance` | Encaminhar |
| `POST` | `/message/forwardMessages/:instance` | Encaminhar (alias) |
| `POST` | `/message/sendButtons/:instance` | Botões interativos |
| `POST` | `/message/sendStatus/:instance` | Status/story |
| `POST` | `/message/getPollVote/:instance` | Agrega votos de enquete |
| `POST` | `/message/sendSticker/:instance` | Sticker (URL anti-SSRF ou base64) |
| `POST` | `/message/sendPtv/:instance` | Vídeo redondo / PTV (URL anti-SSRF ou base64) |

#### `POST /message/sendText/:instance`
**Body**
```json
{ "number": "5511999999999", "text": "Olá!", "delay": 2000, "options": { "quoted": { "key": { "id": "..." } } } }
```
Aceita `text` | `textMessage.text` | `message`. Citação via `quoted.key.id`, `options.quoted.key.id` ou `quotedId`.

#### `POST /message/sendMedia/:instance`
**Body**
```json
{ "number": "5511999999999", "mediatype": "image", "media": "https://..." | "data:...;base64,...", "caption": "...", "fileName": "...", "mimetype": "..." }
```
`mediatype`: `image`, `video`, `audio`, `document`.

#### `POST /message/sendWhatsAppAudio/:instance`
**Body**: `{ "number": "...", "audio": "<url|base64>", "delay": 0 }` — envia como PTT (`audio/mp4`).

#### `POST /message/sendLocation/:instance`
**Body**: `{ "number": "...", "latitude": -15.79, "longitude": -47.88, "name": "...", "address": "..." }`

#### `POST /message/sendContact/:instance`
**Body**
```json
{ "number": "...", "contact": { "fullName": "Fulano", "phoneNumber": "5511999999999" } }
```
`contact` pode ser array.

#### `POST /message/sendPoll/:instance`
**Body**: `{ "number": "...", "name": "Enquete", "values": ["A","B"], "selectableCount": 1 }`

#### `POST /message/reaction/:instance`
**Body**: `{ "reaction": "👍", "key": { "remoteJid": "...", "id": "...", "fromMe": false } }`

#### `POST /message/forwardMessage/:instance` | `/message/forwardMessages/:instance`
**Body**: `{ "number": "...", "message": { "key": { "id": "...", "remoteJid": "..." } } }` (ou `messages: [...]`). A mensagem precisa existir no cache, senão `404`.

#### `POST /message/sendButtons/:instance`
**Body**
```json
{
  "number": "...",
  "title": "...",
  "description": "...",
  "body": "...",
  "footer": "...",
  "protectionMode": "smart_fallback",
  "fallbackTimeoutMs": 12000,
  "buttons": [ { "type": "copy", "text": "Copiar", "code": "123" } ]
}
```
Aceita `body` ou `description` como texto principal. Retorna o objeto `msg` (com `key.id`).

#### `POST /message/sendStatus/:instance`
**Body**
```json
{ "type": "text", "content": "Meu status", "backgroundColor": "#315575", "font": 0, "allContacts": true, "statusJidList": [] }
```
Para mídia: `type` = `image`|`video`|`audio` e `content` = URL ou base64.

#### `POST /message/getPollVote/:instance`
**Body**: `{ "messageId": "3EB0..." }` (ou `{ "message": { "key": { "id": "3EB0..." } } }`).
A mensagem precisa existir no cache/store da sessão (senão `404`).
**Resposta**: `{ "votes": [ ... ] }`

#### `POST /message/sendSticker/:instance`
**Body** (rate limit `bulk`): `{ "number": "5511999999999", "sticker": "https://exemplo.com/sticker.webp" }` (URL `http(s)` com anti-SSRF estrito ou base64).

#### `POST /message/sendPtv/:instance`
**Body** (rate limit `bulk`): `{ "number": "5511999999999", "video": "https://exemplo.com/recado.mp4" }` (aceita `video` ou `media`, URL `http(s)` com anti-SSRF estrito ou base64).

### 19.4 Chat e Presença

| Método | Rota | Descrição |
|--------|------|-----------|
| `POST` | `/chat/whatsappNumbers/:instance` | Verifica números |
| `POST` | `/chat/sendPresence/:instance` | Presença (digitando/gravando) |
| `POST` | `/chat/markMessageAsRead/:instance` | Marca como lida |
| `POST` | `/chat/markChatUnread/:instance` | Marca chat como não lido |
| `POST` | `/chat/updateMessage/:instance` | Edita mensagem enviada |
| `POST` | `/chat/deleteMessageForEveryone/:instance` | Apaga mensagem para todos |
| `POST` | `/chat/findChats/:instance` | Lista chats (`limit`/`offset` opcionais) |
| `POST`/`GET` | `/chat/findContacts/:instance` | Busca contatos (`limit`/`offset` opcionais) |
| `POST` | `/chat/updateContact/:instance` | Atualiza nome local |
| `POST` | `/chat/syncContacts/:instance` | Ressincroniza contatos |
| `POST` | `/chat/fetchHistoryOnDemand/:instance` | Histórico sob demanda |
| `POST` | `/chat/saveContactOnDevice/:instance` | Salva contato no aparelho |
| `POST` | `/chat/findMessages/:instance` | Histórico paginado |
| `POST` | `/chat/getBase64FromMediaMessage/:instance` | Mídia em base64 |
| `POST` | `/chat/fetchProfilePictureUrl/:instance` | Foto de perfil |
| `POST` | `/chat/updateProfileStatus/:instance` | Atualiza recado |
| `POST` | `/chat/fetchProfileStatus/:instance` | Consulta recado |

#### `POST /chat/whatsappNumbers/:instance`
**Body**: `{ "numbers": ["5511999999999", "5511999999999"] }`
**Resposta**
```json
[ { "jid": "5511999999999@s.whatsapp.net", "exists": true, "number": "5511999999999", "name": "Nome", "pushName": "Push", "pushname": "Push", "crmName": null, "lid": null } ]
```

#### `POST /chat/sendPresence/:instance`
**Body**: `{ "number": "...", "presence": "composing", "delay": 3000 }` → `{ "status": "SUCCESS" }`

#### `POST /chat/markMessageAsRead/:instance`
**Body**
```json
{ "readMessages": [ { "remoteJid": "...@s.whatsapp.net", "id": "3EB0...", "participant": "opcional" } ] }
```
→ `{ "status": "SUCCESS" }`

#### `POST /chat/markChatUnread/:instance`
**Body**: `{ "chat": "5511999999999" }` → `{ "status": "SUCCESS" }`

#### `POST /chat/updateMessage/:instance`
**Body**: `{ "number": "5511999999999", "key": { "id": "3EB0...", "remoteJid": "5511999999999@s.whatsapp.net", "fromMe": true }, "text": "Texto editado" }`
Também aceita `messageId` no lugar de `key.id`.

#### `POST /chat/deleteMessageForEveryone/:instance`
**Body**: `{ "number": "5511999999999", "key": { "id": "3EB0...", "remoteJid": "5511999999999@s.whatsapp.net", "fromMe": true } }`
Também aceita `messageId` no lugar de `key.id`.

#### `POST /chat/findChats/:instance`
Aceita query/body opcionais `limit` e `offset` para paginação.
**Resposta**
```json
[
  { "remoteJid": "...", "remoteJidAlt": null, "pushName": "Push", "name": "Nome", "isSaved": true, "profilePicUrl": null, "lastMessage": { "key": {}, "pushName": "...", "messageTimestamp": 1700000000, "message": {} } }
]
```

#### `POST|GET /chat/findContacts/:instance`
**Body** (opcional): `{ "where": { "name": "...", "number": "...", "id": "..." }, "query": "...", "limit": 50, "offset": 0 }`
Também aceita `search`, `name`, `number`, `limit` e `offset` por query string. Resolve online via `onWhatsApp` quando busca por número e não há match local.
```json
[ { "id": "...", "remoteJid": "...", "number": "...", "pushName": "...", "pushname": "...", "name": "...", "crmName": null, "verifiedName": null, "lid": null, "isMyContact": false } ]
```

#### `POST /chat/updateContact/:instance`
**Body**: `{ "number": "...", "name": "...", "pushName": "opcional" }` → `{ "status": "SUCCESS", "contact": { ... } }`

#### `POST /chat/syncContacts/:instance` → `{ "status": "SUCCESS", "result": { ... } }`

#### `POST /chat/fetchHistoryOnDemand/:instance`
**Body**: `{ "jid": "...", "count": 50 }` (ou `remoteJid`)

#### `POST /chat/saveContactOnDevice/:instance`
**Body**: `{ "phone": "...", "name": "..." }` (ou `number`)

#### `POST /chat/findMessages/:instance`
**Body**
```json
{ "where": { "key": { "remoteJid": "...@s.whatsapp.net" } }, "options": { "offset": 20 } }
```
**Resposta**
```json
{ "messages": { "records": [ { "key": {}, "message": {}, "messageTimestamp": 1700000000 } ] } }
```

#### `POST /chat/getBase64FromMediaMessage/:instance`
**Body**: `{ "message": { "key": { "id": "3EB0..." } } }`
```json
{ "base64": "...", "mimetype": "image/jpeg", "fileName": "file" }
```

#### `POST /chat/fetchProfilePictureUrl/:instance`
**Body**: `{ "number": "..." }` → `{ "profilePictureUrl": "https://..." | null }`

#### `POST /chat/updateProfileStatus/:instance`
**Body**: `{ "status": "Meu recado" }` → `{ "status": "SUCCESS", ... }`

#### `POST /chat/fetchProfileStatus/:instance`
**Body**: `{ "number": "..." }` (sem `number` = próprio perfil)

### 19.5 Grupos

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/group/fetchAllGroups/:instance?getParticipants=true` | Lista grupos |
| `GET` | `/group/participants/:instance?groupJid=...` | Participantes |
| `POST` | `/group/updateParticipant/:instance` | add/remove/promote/demote |

#### `GET /group/fetchAllGroups/:instance`
Query params opcionais: `getParticipants=true`, `limit`, `offset`.
```json
[ { "id": "1203...@g.us", "subject": "Grupo", "name": "Grupo", "owner": "...", "creation": 1700000000, "size": 5, "participants": null } ]
```
`participants` preenchido apenas se `getParticipants=true`.

#### `GET /group/participants/:instance?groupJid=...`
```json
{ "participants": [ { "id": "...", "phoneNumber": "...", "admin": null } ] }
```

#### `POST /group/updateParticipant/:instance`
**Body**: `{ "groupJid": "...@g.us", "action": "add", "participants": ["5561999999999"] }`

### 19.6 Labels

| Método | Rota | Descrição |
|--------|------|-----------|
| `GET` | `/label/findLabels/:instance` | Lista etiquetas |
| `POST` | `/label/handleLabel/:instance` | add/remove etiqueta no chat |

#### `GET /label/findLabels/:instance`
```json
[ { "id": "1", "name": "Cliente VIP", "color": 5 } ]
```

#### `POST /label/handleLabel/:instance`
**Body**: `{ "number": "...", "labelId": "1", "action": "add" }` (`add` | `remove`) → `{ "status": "SUCCESS" }`

---

## 20. Eventos de webhook disparados

Cada sessão envia eventos POST para sua URL configurada (com assinatura opcional no header `WEBHOOK_SECRET_HEADER`).

| Evento | Descrição |
|--------|-----------|
| `messages.upsert` | Novas mensagens recebidas/enviadas (inclui respostas de `quick_reply`) |
| `messages.update` | Edições e status de entrega (`status: 3` = entregue/2 checks, `status: 4` = lida) |
| `messages.reaction` | Reações a mensagens |
| `message-receipt.update` | Confirmação detalhada de entrega/leitura |
| `connection.update` | Estado do WebSocket e geração de QR Code |
| `status.upsert` | Novo status/story |
| `status.receipt` | Visualização de status |
| `labels.edit` | Criação/edição de etiqueta |
| `labels.association` | Vínculo de etiqueta a chat/mensagem |
| `contact.resolved` | Identidade (LID ↔ PN) resolvida |

---

## 21. Códigos de erro

| Código | Significado |
|--------|-------------|
| `200`/`201` | Sucesso |
| `400` | Requisição inválida (parâmetros faltando/incorretos) |
| `401` | API key ausente ou inválida (quando exigida) |
| `503` | API key não configurada no servidor em `NODE_ENV=production` (fail-closed) |
| `404` | Recurso não encontrado (sessão, QR indisponível, mensagem não cacheada) |
| `422` | Número não encontrado no WhatsApp |
| `500` | Erro interno / falha de envio |
| `503` | Sessão não conectada ao WhatsApp |

Formato de erro padrão: `{ "success": false, "error": "<mensagem>", "detail": "<opcional>" }` (a camada Evolution usa `{ "status": "ERROR", "message": "..." }`).
