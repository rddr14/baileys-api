# SYSTEM_MAP — baileys-api

Mapa da arquitetura atual e do alvo modular da refatoração P00 (Strangler Fig).
Atualizar sempre que mover ou criar módulos.

## Estado atual (`src/`)

| Arquivo | Linhas | Responsabilidade |
|---|---:|---|
| `src/server.js` | 110 | Bootstrap: carrega `.env`, avisos críticos de segurança (API key/CORS), cria o app via `src/app.js`, GC de uploads, sweep de caches (P1-3) e auto-conexão de sessões com concorrência limitada (`BOOT_CONNECT_CONCURRENCY` 2-3, `BOOT_CONNECT_STAGGER_MS`). Logs via `utils/logger`. |
| `src/app.js` | 67 | Composição do app (P0-3/P1-3/P2-2): `trust proxy` (`TRUST_PROXY`, ver `resolveTrustProxy`), correlação `X-Request-Id`, cabeçalhos de segurança (`helmet`, ver `http/securityHeaders.js`), CORS configurável, JSON/urlencoded (`JSON_BODY_LIMIT`), erro do multer, estáticos, `/health` (liveness com `uptimeSec`/`timestamp`, HTTP 503 durante shutdown) + `/docs` públicos e delegação para `src/http/mounts.js`. Sem `listen`/auto-conexão (testável). |
| `src/http/mounts.js` | 59 | Montagem (P0-3): gate ÚNICO de `apiKeyAuth` (pulando stream/token SSE, que têm auth própria) + espelhos de raiz P0-1 + `app.use('/api', routes)` + `app.use(evolutionRoutes)` + `app.use('/api', evolutionRoutes)`. |
| `src/whatsapp.js` | 32 | Fachada fina: apenas importa e reexporta os módulos de `src/whatsapp/*` (incluindo `globalDirectory`). |
| `src/services/context.js` | 47 | Service Layer (P2-3): `createContext(whatsapp, sessionId)` devolve `{ sessionId, whatsapp, socket, store }` com a dependência de domínio **injetada** (não importa a fachada). `resolveDirectory(whatsapp)` devolve `globalDirectory` ou um stub inerte. Base de `src/services/*` para evitar ciclos. |
| `src/services/messaging.js` | 265 | Envio de mensagens (P2-3): `sendText`, `sendMedia`, `sendWhatsAppAudio`, `sendLocation`, `sendContact`, `sendPoll`, `sendReaction`, `markAsRead`, `typingDelay`. Monta o conteúdo Baileys (texto/mídia/vCard/enquete/reacção) com diferenças por camada via opções (`includeMediaMimetype`, `audioMp4Ptt`, `audioMimetype`) e helpers puros `buildMediaPayload`, `extractMediaInput`, `resolveQuoted`, `stripBase64Prefix`, `sanitizeVCardName`, `buildVCard`. `buildVCard`/`sendContact` sanitizam o nome (remove quebras/control chars, colapsa espaços) contra injeção de propriedades vCard e toleram contatos nulos; o `displayName` mantém o fallback histórico `defaultDisplayName`. Não valida HTTP nem toca em payload/é serializada pelo adapter. Só depende de `fs` (builtin). |
| `src/services/presence.js` | 71 | Presença (P2-3): `canSendPresence(socket)` (guarda `typeof socket?.sendPresenceUpdate === 'function'`), `sendPresence(socket, jid, action)` (no-op se socket inválido), `schedulePause(socket, jid, ms)` (agenda `paused`, devolve `cancel`; `cancel` no-op e sem timer se socket inválido, revalidando no callback), `pauseWithDelay` (modo síncrono; retorna cedo se socket inválido). Regra comum a `routes/presence.js` e `evolution/chats.js`. |
| `src/services/contacts.js` | 100 | Identidade/contato (P2-3): `resolveContactIdentity(whatsapp, store, check, cleanNumber)` centraliza a cascata contacts → chats → última mensagem inbound → diretório global, devolvendo `{ jid, name, pushName, lid, identity, contact }`. Usado por `routes/chats` (`profile/:phone`) e `evolution/chats` (`whatsappNumbers`). Helpers `lastInboundPushName`, `resolveStoreName`, `resolveStorePushName(store, jid, cleanNumber)` (fallback `contacts[cleanNumber]` quando `contacts[jid]` não tem `notify`; retrocompatível com 2 argumentos). |
| `src/whatsapp/connection.js` | 271 | Conexão/socket: `connectToWhatsApp`, cache de versão WA, `installStatusStanzaAck`, getters (`getSocket`, `getStatus`, `getQrCode`, `getStore`, `getSavedSessionIds`, `getAllSessions`). P1-3: `groupCache` via `createGroupCache`; `waLogger` (pino) com `redact` de credenciais/JIDs; logs via `utils/logger`. |
| `src/whatsapp/connectionHandler.js` | 152 | Handler de `connection.update` (QR, close/open, reconexão com backoff) e helpers (`getDisconnectReasonName`, `computeReconnectDelayMs`). Durante shutdown (`isSessionShuttingDown`) suprime reconexão/reset. P1-3: logs estruturados (sem telefone/JID solto). |
| `src/whatsapp/lifecycle.js` | 145 | Ciclo de vida: `logout`, `resetSession` (401/loggedOut — fecha socket+SQLite e apaga SÓ o SQLite de auth, preservando webhooks/settings/labels; P1-3 também limpa resíduos em memória), `deleteSession` (exclusão definitiva: apaga auth + `webhooks.json`/`session_settings.json`/`labels_<id>.json`/`label_assocs_<id>.json` + estado em memória da sessão via `clearSessionMemoryState`: ACKs, métricas de webhook, tokens SSE), `gracefulShutdown` (controlador idempotente, `setShutdownHandler`), `isSessionShuttingDown`/`isShuttingDown` e listeners únicos de `SIGINT`/`SIGTERM`. Aceita `createGroupCache` e sweep da P1-3. P2-2: `closeSessionResources` limpa o cache de `onWhatsApp` do socket. |
| `src/http/shutdown.js` | 156 | Shutdown gracioso testável (P1-1/P1-2/P1-3): `createGracefulShutdown({ sessions, getServer, stopTimers, stopWebhookQueue, closeGlobalDirectory, exit, log, ... })` — marca shutdown, para timers (GC de uploads + **sweep de caches P1-3**), **para a fila de webhooks**, encerra SSE, `server.close()`, fecha sockets Baileys sem reset/reconexão, checkpoint+close dos SQLite e timeout de segurança (~10s, `unref`) que força `exit(1)`; saída graciosa `exit(0)` é injetada. O `log` padrão (P1-3) usa `utils/logger`. |
| `src/http/requestContext.js` | 72 | Correlação de requisições (P1-3): `createRequestContextMiddleware` lê/sanitiza `x-request-id` (ou gera `crypto.randomUUID()`), devolve `X-Request-Id` e loga `method`/`path`/`status`/`durationMs` em `res.on('finish')` (sem query string; silencioso em `LOG_LEVEL=silent`). |
| `src/utils/logger.js` | 179 | Logger estruturado leve (P1-3, sem deps externas): níveis `LOG_LEVEL` (`debug/info/warn/error/silent`), formato `LOG_FORMAT` (`json`/`text`, default `json` em produção), redação automática de campos sensíveis (`secret`, `apikey`, `authorization`, `token`, `password` e variações). `createLogger`/`logger`/`redact`/`isLevelEnabled`. |
| `src/utils/memoryCache.js` | 142 | Cache limitado genérico (P1-3): `createBoundedCache({ maxEntries, ttlMs, now })` (cap com eviction LRU + TTL **por entrada**, `get`/`has`/`getMeta`/`sweep`) e `createSweepTimer` (`setInterval(...).unref()`, devolvido ao chamador). Relógio dinâmico (`defaultNow`). Sem dependências internas. |
| `src/utils/atomicWrite.js` | 170 | Escrita atômica serializada (P1-3, sem deps internas): temp no mesmo diretório + `fsync` + `rename`; fila por caminho (`writeFileAtomic`/`Sync`, `mutateJsonFile` = leitura-modificação-escrita serializada, `removeFileSerialized`), `serializeJson` e `getPendingWriteCount`. |
| `src/http/sseClients.js` | 77 | Rastreador de conexões SSE ativas (P1-1/P2-2): `addSseClient`, `removeByResponse`, `getSseClientCount`, `closeAllSseClients` (encerra streams keep-alive no shutdown). P2-2: `getSseMaxClients()` (`SSE_MAX_CLIENTS`, default 50) e `hasSseCapacity()` para impor o limite de conexões simultâneas. Compartilhado por `src/routes/sse.js` e `src/http/shutdown.js` (sem importar o router no shutdown). |
| `src/http/rateLimit.js` | 127 | Rate limiting perimetral (P2-2, `express-rate-limit`): presets `auth`/`session`/`bulk`/`sync` (janela/`max` via `RATE_LIMIT_*_WINDOW_MS`/`_MAX`, defaults 60s e 30/30/120/30), `createRateLimiter`, `resolveTrustProxy` (`TRUST_PROXY`) e handler 429 consistente (`{ success:false, error, code:'RATE_LIMITED', retryAfter }` + `Retry-After`). Aplica em rotas sensíveis (sessões, `sse-token`, envios Evolution, disparos e `sync-crm`). |
| `src/http/securityHeaders.js` | 74 | Cabeçalhos de segurança (P2-2, `helmet`): `selectiveSecurityHeaders()` aplica CSP completa apenas em HTML (`/docs`, `/`, `*.html`) compatível com `<style>`/`<script>` inline e Google Fonts; API JSON/SSE recebem headers leves sem CSP (não quebra `EvolutionApiService.php`/Laravel/EventSource). `isHtmlResponse` está exposto para testes. |
| `src/utils/sqlite.js` | 70 | Higiene SQLite (P1-1): `applyStandardPragmas(db)` (WAL + synchronous NORMAL + busy_timeout 5000), `checkpointAndClose(db)` (`wal_checkpoint(TRUNCATE)` + `close()` tolerante a banco fechado) e `isDbOpen`. Sem dependências internas. |
| `src/whatsapp/statusOperations.js` | 317 | Status/stories: `sendTextStatus`, `sendMediaStatus`, `deleteStatus`, `listStatuses`, `readStatus`, `reactStatus`, `findMessageById` e `resolveStatusJidList`. |
| `src/whatsapp/profileStatus.js` | 84 | Perfil/privacidade de status: `updateProfileStatus`, `fetchProfileStatus`, `getStatusPrivacy`, `updateStatusPrivacy`. |
| `src/whatsapp/state.js` | 230 | Estado compartilhado em memória (`sessions`, ACKs limitados da P1-3), constantes/TTL/caps de memória e helpers puros (JID, cache de grupo com cap `GROUP_CACHE_MAX_ENTRIES`, unwrap). Exporta `createGroupCache`, `clearSessionDeliveryState`, `startMemoryCacheSweep`/`stopMemoryCacheSweep`. |
| `src/whatsapp/deliveryAck.js` | 48 | ACKs de entrega (`markMessageDelivered`, `waitForDeliveryAck`). P1-3: `deliveredMessageIds` é um cache limitado (cap 5000 + TTL 2min por entrada; sem um timer por ACK). |
| `src/whatsapp/persistence.js` | 337 | Persistência em JSON: webhooks, settings de sessão, online/buttons e labels — escritas atômicas serializadas (P1-3, `utils/atomicWrite`); `resetSessionData` (async, P1-1/P1-3/P2-2) remove webhook/settings/labels e **labelAssocs** de uma sessão aguardando a fila. P2-2: `getPersistedLabelAssocs`/`savePersistedLabelAssocs` (arquivo separado `label_assocs_<id>.json`, atômico/serializado) e `applyLabelAssociation` (merge puro add/remove de jid→labelIds). |
| `src/whatsapp/webhooks.js` | 119 | Disparo de webhooks (`sendWebhook`/`postWebhook`) com assinatura, validação anti-SSRF (`assertSafeWebhookUrl`) e redirects manuais revalidados. A partir de P1-2, `sendWebhook` **enfileira** na fila em memória (`webhookQueue`) em vez de enviar direto; `postWebhook` aceita `AbortSignal` e o `dispatch` da fila chama `postWebhook` com URL/headers já montados (payload/headers/secret/SSRF intactos). Exporta `getWebhookMetrics`, `resetWebhookMetrics`, `shutdownWebhookQueue`, `clearWebhookSession`. |
| `src/whatsapp/webhookQueue.js` | 302 | Fila de webhooks em memória (P1-2/P1-3): `createWebhookQueue({ dispatch, ... })` com concorrência limitada (`WEBHOOK_MAX_CONCURRENCY`), timeout por tentativa via `AbortController` (`WEBHOOK_TIMEOUT_MS`), retry com backoff exponencial + jitter só para erros transitórios (rede/timeout/HTTP 408/429/5xx; sem retry para 4xx e SSRF), limite de fila (`WEBHOOK_MAX_QUEUE_SIZE`, descarte contabilizado em `dropped`) e `stop()` idempotente (cancela retries com timers `.unref()`). Logs estruturados de descarte/retry via `utils/logger` (injetável). Métodos: `enqueue`, `stop`, `getMetrics`, `forgetSession`, `reset`. Reexporta helpers. |
| `src/whatsapp/webhookQueueHelpers.js` | 142 | Helpers puros da fila (P1-2, sem estado nem dependências de domínio): `DEFAULTS`, `readEnvConfig` (`WEBHOOK_*`), `classifyError` (retryable vs permanente/SSRF), `isTransientStatus`, `computeRetryDelay` (backoff+jitter 0-30% com teto 30s), `abortError`, `sanitizeMessage`, `createEmptyMetrics`, `stripUndefined`. |
| `src/whatsapp/webhookQueueMetrics.js` | 155 | Store de métricas em memória (P1-2): contadores globais e por `sessionId` (`enqueued`, `delivered`, `failed`, `retried`, `dropped`), gauges (`active`/`queued`) e últimos eventos (`lastDeliveryAt`, `lastErrorAt`, `lastError`, `lastLatencyMs`). `getMetrics(sessionId?)`, `forgetSession`, `reset`. Consumível na P1-3 (observabilidade/healthcheck). Sem dependências de domínio. |
| `src/whatsapp/contacts.js` | 326 | Contatos: merge, pushName, vCards, indexação LID<->PN, resync, update e save. |
| `src/whatsapp/identities.js` | 100 | Resolução de identidade (`findGlobalPushName` delega à busca em lote/índice da P1-3, `resolveParticipantIdentity`). |
| `src/whatsapp/contactsBatch.js` | 303 | Resolução em LOTE de contatos/pushName (P1-3): `buildContactResolver`, `buildContactIndex` (Map `jid -> pushName` com cap `PUSHNAME_INDEX_MAX_ENTRIES`), `findGlobalPushNameFast`, `normalizeJidList`. Depende de `globalDirectory` + `state` (sem ciclos). |
| `src/whatsapp/store.js` | 340 | Store da sessão (`createStore`, `pushMessageWithLimit`), bindings de `ev.on(...)`, debounce/flush e backfill. P1-3: sem `[DEBUG-RECV]` (sem conteúdo/PII), logs via `utils/logger`. P2-2: `labelAssocs` carregado de `label_assocs_<id>.json` e persistido atomicamente a cada `labels.association` (via `applyLabelAssociation`). |
| `src/whatsapp/statuses.js` | 174 | Status/stories em memória (`pruneStatuses`, `pruneStatusReceipts` P1-3, `recordStatusMessage`, `recordStatusReceipt`). `pruneStatuses` remove leitores de statuses expirados/orfãos na mesma passada; `statusReceipts` limitado (máx. 500 statuses, 1000 leitores por status). |
| `src/whatsapp/messages.js` | 199 | Operações de mensagem/mídia (`findChatMessagesByPhone`, `getMessageMetadata`, `downloadMedia`, `fetchChatHistory`). |
| `src/routes.js` | 39 | Agregador fino: importa e monta os sub-routers de `src/routes/*` preservando a ordem histórica exata das rotas. A partir da P1-3 monta `routes/health` (`GET /metrics`) logo após o guard de identificador. P2-1: `presence` passou a vir de `routes/presence.js` na mesma posição. |
| `src/routes/health.js` | 55 | Observabilidade (P1-3): `createHealthRouter({ isShuttingDown })` (`GET /api/metrics`, sob o gate de API key) e `buildLivenessBody` (corpo do `/health` público com `uptimeSec`/`timestamp`). |
| `src/http/metrics.js` | 128 | Coletores de métricas (P1-3): `buildMetricsSnapshot` (uptime, pid, versão Node, `memory`, `sessions` por estado, `sse`, `webhooks`, `uploads`), sem varredura de disco pesada e sem secrets. |
| `src/routes/sse.js` | 163 | SSE de atendimento: `/atendimento-events/stream`, `/atendimento-events/emit` (`atendimentoSseClients`, `broadcastAtendimentoSse`) e `POST /sse-token` (auth explícita via `apiKeyAuth` + rate limit `auth`). O stream aceita header de API key OU `?sseToken=` (token efêmero de uso único); a API key permanente nunca é aceita na query. Conexões ativas registradas em `http/sseClients` (encerradas no shutdown). P2-2: limite `SSE_MAX_CLIENTS` (excedeu → 429 `SSE_MAX_CLIENTS`) e liberação idempotente no `close`/`finish`. |
| `src/http/cors.js` | 111 | CORS da P0-3: `CORS_ORIGINS` (CSV, origens exatas), sem `Origin` sempre aceito, produção sem allowlist bloqueia cross-origin (same-origin liberado) e aviso de boot. |
| `src/http/sseTokens.js` | 116 | Tokens SSE efêmeros (P0-3/P1-3): `crypto.randomBytes(32)`, uso único, TTL 60s e limpeza lazy de expirados; `issueSseTokenForSession` (prefixo `<sessionId>.`) e `clearSseTokensMatching` (limpeza por sessão em reset/delete). |
| `src/routes/directory.js` | 59 | Diretório global: `/directory/sync-crm`, `/directory/stats`, `/directory/resolve/:query`. P2-1: `sync-crm` limita o lote a `directorySyncMaxItems()` (`DIRECTORY_SYNC_MAX_ITEMS`, default 5000); acima do teto → 400 `BATCH_TOO_LARGE`. P2-2: `sync-crm` sob rate limit `sync`. |
| `src/routes/sessions.js` | 148 | Sessões (`/sessions`, `start`, `status`, `qr`, `logout`, `session`, `webhook`, `online-status`) e segmento `buttonSettingsRouter` (`button-settings`). P2-2: `start`/`logout`/`delete session` sob rate limit `session`. |
| `src/routes/chats.js` | 318 | `router`: `check-number` e `profile/:phone`; `listRouter`: `chats*` e `contacts*` (exceto `contacts/save-device`, extraído na P2-1). P1-3: `/contacts` resolve identidades/pushName em lote (`contactsBatch`). P2-1: `number`/`jid`/`phone`/`name`/`chat` normalizados (`docs` P2-1). **P2-3:** `profile/:phone` delega a identidade a `services/contacts`. |
| `src/routes/chatsSaveDevice.js` | 28 | `POST /:sessionId/contacts/save-device` (extraído de `routes/chats.js` na P2-1 para manter ≤350 linhas). `phone`/`name` normalizados (`toSafeString`), objeto/array/null → 400. |
| `src/routes/messages.js` | 300 | Segmentos `textMediaRouter` (`messages/text`, `messages/media`), `presenceRouter` (reatribuído para `routes/presence.js` na P2-1) e `restRouter` (`location`, `poll`, `contact`, `react`, `read`, `download-media`). P2-1: `number`/`message`/`lat`/`lng`/`values`/`typingDelay` validados; `coerceTextItems` para enquetes. **P2-3:** adaptador fino sobre `services/messaging` (montagem de conteúdo) + `services/context`; JID via `resolveJid` strict e citação via `findMessageById`. |
| `src/routes/presence.js` | 83 | `presence` nativa (extraída de `messages.js` na P2-1). P2-1: `number` validado e `duration` limitado por `delayLimits('presence')` (`PRESENCE_DURATION_*_MS`). **P2-3:** usa `services/presence` (`sendPresence`/`schedulePause`/`pauseWithDelay`); JID via `toPhoneJid`. |
| `src/routes/messagesButtons.js` | 189 | Segmento de botões interativos (`messages/buttons`, `messages/copy`) com `handleSendButtons` e camada anti-bloqueio. P2-1: `number` validado, `body` obrigatório em `messages/buttons`. |
| `src/routes/groups.js` | 157 | Rotas de grupos (`groups*`). P2-1: `participants` normalizado e limitado por `groupParticipantsMaxItems()` (`GROUP_PARTICIPANTS_MAX_ITEMS`); lote acima do teto → 400 `BATCH_TOO_LARGE`. |
| `src/routes/labels.js` | 184 | Rotas de etiquetas (`labels*`). P2-1: `number`/`labelId`/`messageId` normalizados (sem `.includes` em null/objeto). |
| `src/routes/catalog.js` | 105 | Catálogo/coleções/produtos (`catalog`, `collections`, `product-*`). |
| `src/routes/statuses.js` | 323 | Status/stories (`status/*`) e recado/status de perfil (`profile/status*`). P2-1: `status/react` exige `messageId`/`participant` como texto/JID. |
| `src/evolutionRoutes.js` | 22 | Agregador fino: importa e monta os sub-routers de `src/evolution/*` preservando a ordem histórica das rotas. |
| `src/evolution/shared.js` | 57 | Helpers compartilhados da camada Evolution: `requireConnection` parametrizado para `instance`, `resolveJid` com fallback (P2-1: tolera não-string sem TypeError) e `resolveQuotedOption`; reexporta `sendInvalid`/`delayLimits`. |
| `src/evolution/instances.js` | 169 | Instância e sessões (`/instance/*`): `fetchInstances`, `create`, `connect`, `connectionState`, `logout`, `delete`, `update`. P2-2: `create`/`connect`/`logout`/`delete` sob rate limit `session`. |
| `src/evolution/webhooks.js` | 68 | Configuração de webhooks (`/webhook/*`): `find` e `set`. |
| `src/evolution/messages.js` | 272 | Envio de mensagens (`/message/*`): `sendText`, `sendMedia`, `sendWhatsAppAudio`, `sendLocation`, `sendContact`, `sendPoll`, `reaction`, `forwardMessage`/`forwardMessages` e segmento `buttonsRouter` (delega `sendButtons` a `evolution/sendButtons.js`). P2-1: destinatário/mídia/delay (`TYPING_DELAY_*_MS`) validados. P2-2: envios/disparos (`sendText`, `sendMedia`, `forwardMessage(s)`, `sendButtons`) sob rate limit `bulk`. **P2-3:** adaptador fino sobre `services/messaging` (mídia via `downloadSafeBuffer` anti-SSRF, `readMediaBuffer`; mimetype/áudio por camada via `mediaOptions`). |
| `src/evolution/sendButtons.js` | 94 | Handler `POST /message/sendButtons/:instance` (extraído de `evolution/messages.js` na P2-1). Fluxo `text_only`/`dual`/`smart_fallback` idêntico; `number` validado. |
| `src/evolution/chats.js` | 301 | Chat e presença (`/chat/*`): `whatsappNumbers`, `sendPresence`, `markMessageAsRead`, `markChatUnread`, `findChats`, `findContacts`, `updateContact`, `syncContacts`, `fetchHistoryOnDemand`, `saveContactOnDevice`, `getBase64FromMediaMessage`, `fetchProfilePictureUrl` (`findMessages` extraído na P2-1). P1-3: `findChats` resolve pushName em lote. P2-1: `numbers`/`delay`/`jid` normalizados. P2-2: `whatsappNumbers` usa `cachedOnWhatsApp`. **P2-3:** `whatsappNumbers` usa `services/contacts`, `sendPresence`/`markMessageAsRead` usam `services/presence`/`services/messaging`. |
| `src/evolution/findMessages.js` | 34 | `POST /chat/findMessages/:instance` (extraído de `evolution/chats.js` na P2-1 para manter ≤350 linhas). Contrato idêntico. |
| `src/evolution/findContactsHelper.js` | 210 | Sub-helper interno de busca de contatos para `chats.js`. P1-3: identidades/pushName em lote (`contactsBatch`). P2-2: resolução online por número usa `cachedOnWhatsApp`. |
| `src/evolution/groups.js` | 126 | Grupos (`/group/*`): `fetchAllGroups`, `participants`, `updateParticipant`. P2-1: `participants` normalizado e limitado (`GROUP_PARTICIPANTS_MAX_ITEMS`). |
| `src/evolution/labels.js` | 63 | Etiquetas (`/label/*`): `findLabels`, `handleLabel`. P2-1: `number`/`labelId` validados. |
| `src/evolution/statuses.js` | 107 | Status/stories e perfil (`/message/sendStatus`, `/chat/updateProfileStatus`, `/chat/fetchProfileStatus`). P2-2: `sendStatus` (disparo em massa) sob rate limit `bulk`. |
| `src/http/middlewares.js` | 61 | Middlewares HTTP compartilhados: factory `createRequireConnection({ paramName, entityLabel }, { getSocket, getStatus })`, `createValidateSessionParam({ paramName, entityLabel })` (valida `:sessionId`/`:instance` no handler, 400 sem stacktrace) e reexport da instância `upload` do multer (definida em `src/http/uploads.js`). |
| `src/http/uploads.js` | 77 | Upload (P0-2): instância `multer` com `dest = UPLOADS_DIR` e `limits { fileSize: UPLOAD_MAX_BYTES, files: 1 }`, `uploadSingle(field)` (cleanup de segurança em `res.on('finish'/'close')`), `cleanupRequestUploads(req)` (remove `req.file`/`req.files`), `uploadErrorHandler` (`LIMIT_FILE_SIZE` → HTTP 413 JSON) e `getUploadMaxBytes`. Depende apenas de `src/utils/uploadCleanup.js`. |
| `src/utils/ssrf.js` | 335 | Anti-SSRF (P0-2): `classifyIp` (IPv4, IPv6, IPv4-mapped/compat), `assertSafeExternalUrl`/`downloadSafeBuffer` (modo mídia estrito, redirects manuais até 3 revalidados, timeout `MEDIA_DOWNLOAD_TIMEOUT_MS`, tamanho `MEDIA_DOWNLOAD_MAX_BYTES`) e `assertSafeWebhookUrl` (metadata sempre bloqueada; loopback/privados só via `WEBHOOK_ALLOWED_HOSTS`). Sem dependências internas (axios tardio). |
| `src/utils/uploadCleanup.js` | 102 | Cleanup/GC de uploads (P0-2): `getUploadsDir` (`UPLOADS_DIR`, padrão `uploads/`), `getOrphanTtlMs` (`UPLOAD_ORPHAN_TTL_MS`, padrão 1h), `safeUnlink` (ignora `ENOENT`), `cleanupOrphanUploads({ dir, ttlMs, now })` e `startUploadsGc` (`setInterval(...).unref()`). Sem dependências internas. |
| `src/http/jid.js` | 82 | Helpers de JID: `formatJid`, `resolveJid(sock, number, { strict })`, `matchPhone`. P2-1: não lança TypeError em `null`/objeto/array; `strict` lança erro claro quando não há dígitos. P2-2: usa `cachedOnWhatsApp` (TTL curto) em vez de `onWhatsApp` direto. |
| `src/http/validation.js` | 180 | Camada de validação (P2-1, sem deps externas): `ValidationCollector` (`requireTarget`, `requireString`, `optionalString`, `requireTargetList`, `requireNumberInRange`, `normalizeOptionalNumber`, `respond`), `sendInvalid`/`validationErrorPayload` (envelope `{ status:'ERROR', error, code, details }`, campos de conteúdo mascarados como `input`) e `detail`. Reexporta normalizadores de `validationValues.js`. |
| `src/utils/sessionId.js` | 91 | Base de identificadores (P0-1, sem deps internas): `SESSION_ID_REGEX` (`^[a-zA-Z0-9_-]{1,64}$`), `isValidSessionId`/`isLooseSessionId`/`assertValidSessionId` e `resolveInsideBase` (contenção de caminho). Consumido por `sqliteAuthState`, `whatsapp/persistence`, `whatsapp/connection`, `http/middlewares`, `http/sessionUrlGuard` e `routes/valueRoutes`/`evolution/valueRoutes`. |
| `src/http/sessionUrlGuard.js` | 77 | Guard de identificador no agregador (P0-1): `createUrlGuardSessionId({ entityLabel })` montado via `router.use` em `routes.js`/`evolutionRoutes.js`; inspeciona `baseUrl+url`/`url`/`originalUrl` (Express 5 não decodifica `req.url` em `app.use`) e responde 400 sem tocar no domínio. |
| `src/routes/valueRoutes.js` | 99 | Espelho de validação das rotas nativas na raiz (P0-1, redundância defensiva fora de `/api`): `registerValueRoutes(app)` registra `ROUTE_TABLE` com `guard` + `validate` e responde 404 padrão (400 se identificador inválido). Montado apenas em `server.js`; não altera o snapshot. |
| `src/evolution/valueRoutes.js` | 72 | Espelho de validação das rotas Evolution na raiz (P0-1): `registerEvolutionValueRoutes(app)` registra `ROUTE_TABLE` (`:instance`) com `guard` + `validate`; deve vir ANTES de `app.use(requireApiKey, evolutionRoutes)`. Montado apenas em `server.js`; não altera o snapshot. |
| `src/http/validationValues.js` | 116 | Normalizadores puros (P2-1): `digitsOnly`, `toSafeString`, `normalizeTarget`, `normalizeTargetList`, `toPhoneJid`, `toInteger`, `hasJidSuffix`, `isPlainObject`. Nunca produzem `"null"`/`"[object Object]"`. |
| `src/http/validationLimits.js` | 67 | Limites de borda configuráveis (P2-1): `delayLimits('typing'|'presence')` (`TYPING_DELAY_MIN_MS`/`MAX`, `PRESENCE_DURATION_MIN_MS`/`MAX`, default 0–15000), `directorySyncMaxItems()` (`DIRECTORY_SYNC_MAX_ITEMS`, default 5000) e `groupParticipantsMaxItems()` (`GROUP_PARTICIPANTS_MAX_ITEMS`). Valores inválidos voltam ao default; `min` nunca ultrapassa `max`. |
| `src/http/messagePreview.js` | 92 | Helpers de mensagem: `extractLastMessagePreview`, `normalizeMessageTimestamp`, `resolveQuotedOption(getStore, ...)`. |
| `src/http/buttons.js` | 141 | Helpers de botões: `sendFallbackTextAndCodes`, `formatInteractiveButtons`, `buildInteractiveMessageContent`, `generateInteractiveMessage`. |
| `src/globalDirectory.js` | 508 | Diretório global de contatos (SQLite). Único arquivo acima do limite de 350 linhas (exceção aprovada do P00; não modularizado). Abre em WAL via `utils/sqlite`, aplica esquema/migração via `globalDirectorySchema.js` (P2-2) e expõe `closeGlobalDirectory()` (`wal_checkpoint(TRUNCATE)` + `close()`). P2-2: `lid_pn_map` ganhou `phone_last8` indexado (busca fuzzy por último-8 sem table scan). |
| `src/globalDirectorySchema.js` | 107 | Esquema e migração do diretório global (P2-2, sem deps internas): `applySchema` (tabelas/índices idempotentes + migração `phone_last8` em `lid_pn_map` em transação `IMMEDIATE`), `INDEXES` (canônico p/ testes), `explainQueryPlan`/`readQueryPlanNode`/`listIndexNames`. |
| `src/utils/onWhatsAppCache.js` | 142 | Cache em memória de `onWhatsApp` (P2-2, depende só de `utils/memoryCache`): `cachedOnWhatsApp(sock, number)` com TTL curto (`ONWHATSAPP_CACHE_TTL_MS`, default 15min), cap/LRU (`ONWHATSAPP_CACHE_MAX_ENTRIES`, default 5000) via `utils/memoryCache`, coalescing de chamadas em voo por socket (WeakMap, sem vazar) e erros não cacheados. `removeCachedOnWhatsApp`/`clearOnWhatsAppCache` limpam no reset/delete. Consumido por `http/jid`, `routes/chats`, `evolution/chats`, `evolution/findContactsHelper` e `whatsapp/lifecycle`. |
| `src/sqliteAuthState.js` | 309 | Persistência de estado de autenticação (auth state) em SQLite. Pragmas via `utils/sqlite` (WAL/NORMAL/busy_timeout 5000); a instância expõe `close()`/`closeDb()` (checkpoint+close). |
| `src/apiKeyAuth.js` | 100 | Autenticação por API key (`API_KEYS` e alias `API_KEY`): headers `x-api-key`/`apikey`/`Authorization: Bearer`. Em `NODE_ENV=production` sem chave é fail-closed (HTTP 503) e loga erro crítico no boot; em dev/teste permanece aberto. |

## Alvo modular

```mermaid
graph TD
  server[src/server.js]
  app[src/app.js]

  server --> app
  app --> http[src/http/*]
  app --> routes[src/routes/*]
  app --> evo[src/evolution/*]
  app --> wa[src/whatsapp/*]

  http --> httpmw[middlewares: auth, cors, json]
  http --> httpcors[cors: CORS_ORIGINS / same-origin]
  http --> httpsse[sseTokens: token efêmero de uso único]
  http --> httperr[error handling]

  httputil[src/http/: shared helpers]
  httputil --> httpmiddlewares[middlewares: requireConnection factory, multer upload]
  httputil --> httUploads[uploads: multer limits, cleanup, 413]
  server --> utils[src/utils/*]
  utils --> utilsSsrf[ssrf: anti-SSRF]
  utils --> utilsCleanup[uploadCleanup: TTL GC]
  httputil --> httpjid[jid: formatJid, resolveJid, matchPhone]
  httputil --> httppreview[messagePreview: preview, timestamp, quoted]
  httputil --> httpbuttons[buttons: fallback, format, build content]
  routes --> httputil
  evo --> httputil

  routes --> routesess[sessions]
  routes --> routemsg[messages]
  routes --> routechat[chats & contacts]
  routes --> routegroup[groups]
  routes --> routelabel[labels]
  routes --> routestatus[status / catalog]

  evo --> evoinstance[instance]
  evo --> evowebhook[webhook]
  evo --> evomessage[message]
  evo --> evochat[chat]
  evo --> evogroup[group]
  evo --> evolabel[label]
  evo --> evostatus[status / profile status]
  evo --> evoshared[shared: requireConnection, resolveJid, resolveQuotedOption]
  evochat --> evofindcontacts[findContactsHelper]

  services[src/services/* P2-3]
  services --> svccontext[context: createContext, resolveDirectory]
  services --> svcmessaging[messaging: sendText/Media/Audio/Location/Contact/Poll/Reaction/Read]
  services --> svcpresence[presence: sendPresence, schedulePause, pauseWithDelay]
  services --> svccontacts[contacts: resolveContactIdentity]
  routemsg --> svcmessaging
  routemsg --> svccontext
  routemsg2[routes/presence] --> svcpresence
  routechat --> svccontacts
  evomessage --> svcmessaging
  evomessage --> svccontext
  evochat --> svccontacts
  evochat --> svcpresence
  evochat --> svcmessaging

  wa --> facadefile[src/whatsapp.js: facade]
  facadefile --> waconn[connection]
  facadefile --> walife[lifecycle]
  facadefile --> wastatops[statusOperations]
  facadefile --> waprofile[profileStatus]
  waconn --> waconnhandler[connectionHandler]
  waconnhandler --> waconn
  walife --> httpshutdown[http/shutdown: createGracefulShutdown]
  httpshutdown --> httpsseclients[http/sseClients: SSE tracker]
  httpshutdown --> gdir
  httpsseclients --> routesse[sse]
  server --> httpshutdown
  walife --> sqlite
  gdir --> sqliteutil[utils/sqlite: pragmas + checkpoint]
  sqlite --> sqliteutil
  wastatops --> waconn
  waprofile --> waconn
  waprofile --> wastatops
  wa --> wastore[store & persistence]
  wa --> wawebhook[webhooks]
  wa --> wacontact[contacts & directory]  wa --> wamessage[message operations]
  wa --> wastatus[status / presence]

  wa --> wamods[src/whatsapp/*]
  wamods --> wastate[state: shared memory & constants]
  wamods --> wadelivery[deliveryAck]
  wamods --> wapersist[persistence]
  wamods --> wawebhook2[webhooks]
  wadelivery --> wastate
  wapersist --> wastate
  wawebhook2 --> wapersist
  wawebhook2 --> wawebhookqueue[webhookQueue]
  wawebhook2 --> utilsSsrf2[utils/ssrf]
  wawebhookqueue --> wqhelpers[webhookQueueHelpers]
  wawebhookqueue --> wqmetrics[webhookQueueMetrics]
  wqmetrics --> wqhelpers
  walife --> wawebhook[webhooks]
  wawebhook --> wawebhookqueue

  routemsg --> wa
  routelabel --> wa
  wastore --> sqlite[src/sqliteAuthState.js]
  wacontact --> gdir[src/globalDirectory.js]
```

## Regras de dependência

- `src/http/*` não depende de domínio (apenas de pacotes externos como `multer` e
  `@whiskeysockets/baileys`). Acesso a sessão/store é injetado pelas camadas que
  consomem os helpers: `createRequireConnection(..., { getSocket, getStatus })` e
  `resolveQuotedOption(getStore, ...)`.
- `src/routes.js` é um agregador fino que monta os sub-routers de `src/routes/*`
  na ordem exata do arquivo original. A ordem não é contígua por domínio
  (`check-number`/`profile` antes de `messages`; `button-settings` no meio do bloco
  de mensagens; `presence` intercalado), por isso o agregador monta segmentos
  na posição histórica: `sse` → `directory` → `sessions.router` → `chats.router` →
  `messages.textMediaRouter` → `sessions.buttonSettingsRouter` → `messagesButtons` →
  `messages.presenceRouter` → `messages.restRouter` → `chats.listRouter` → `groups` →
  `labels` → `catalog` → `statuses`. Alterar essa ordem muda o contrato HTTP.
- `src/evolutionRoutes.js` é um agregador fino que monta os sub-routers de `src/evolution/*`
  na ordem exata do arquivo original: `instances` → `webhooks` → `messages.router` → `chats` →
  `groups` → `labels` → `messages.buttonsRouter` → `statuses`. O bloco de botões (`sendButtons`)
  fica fisicamente entre labels e status no arquivo original, por isso é um segmento próprio do
  agregador e não é contíguo a `messages`.
- `src/evolution/*` compartilham `src/evolution/shared.js` (sem dependência entre domínios);
  `chats.js` é o único que importa `findContactsHelper.js`. Nenhum sub-router importa outro
  sub-router (sem ciclos).
- `src/routes.js` e `src/evolutionRoutes.js` usam os helpers de `src/http/*`
  parametrizados para preservar diferenças (ex.: `resolveJid` strict vs fallback,
  `sessionId` vs `instance`, aliases de campos de botão).
- `src/routes/*` e `src/evolution/*` dependem de `src/whatsapp/*` (via fachada).
- `src/whatsapp/*` não depende de routers (evita ciclos).
- Fachadas (`src/whatsapp.js`, `src/routes.js`, `src/evolutionRoutes.js`) mantêm os
  nomes exportados para preservar o contrato consumido por `src/server.js` e testes.
- Dentro de `src/whatsapp/*`, `state.js` é a base sem dependências internas; `deliveryAck`
  e `persistence` dependem apenas de `state`; `webhooks` depende de `persistence` (sem ciclos).
- `identities` e `messages` dependem apenas de `state`/`globalDirectory`; `contacts` depende de
  `state`, `webhooks` e `identities`; `statuses` depende de `state`; `store` depende de
  `state`, `deliveryAck`, `persistence`, `webhooks`, `contacts` e `statuses`. Nenhum módulo de
  `src/whatsapp/*` importa a fachada `src/whatsapp.js` (sem ciclos).
- `connection` depende de `state`, `persistence`, `store` e `connectionHandler`; `connectionHandler`
  depende de `state`, `persistence` e `webhooks` e usa `require` tardio (dentro de callbacks) de
  `connection`/`lifecycle`, evitando ciclo de carregamento. `lifecycle` depende de `state`,
  `sqliteAuthState`, `persistence` (`resetSessionData`) e `http/shutdown` (sem ciclo: `http/shutdown`
  depende de `http/sseClients` e `globalDirectory`, não de `whatsapp/*`); `http/sseClients` depende
  apenas de `http`. `statusOperations` depende de `state`, `connection` e `statuses`; `profileStatus`
  depende de `connection` e `statusOperations`. Nenhum desses importa a fachada.
- Os listeners `SIGINT`/`SIGTERM` são registrados uma única vez em `lifecycle` (via `process.once`),
  independentemente de quantos módulos exigirem a fachada. `server.js` instala o handler completo
  (com `server.close()` e GC) via `lifecycle.setShutdownHandler`.
- **P1-2**: `webhookQueueHelpers` é base sem dependências internas; `webhookQueueMetrics` depende só
  de `webhookQueueHelpers`; `webhookQueue` depende dos dois (sem ciclo). `webhooks` depende de
  `persistence`, `utils/ssrf` e `webhookQueue`. `lifecycle` depende de `webhooks`
  (`shutdownWebhookQueue`/`clearWebhookSession`) e de `http/shutdown` (recebe `stopWebhookQueue`
  por injeção; `http/shutdown` não importa `webhooks`, evitando ciclo). Nenhum desses importa a
  fachada `src/whatsapp.js`.
- **P1-3**: `utils/memoryCache` e `utils/logger` são bases sem dependências internas;
  dependem deles, respectivamente, `whatsapp/state` (cache limitado + sweep) e
  `http/requestContext`/`http/shutdown`/`whatsapp/webhookQueue` (log). `http/metrics`
  depende de `whatsapp/state`, `http/sseClients`, `whatsapp/webhooks`, `utils/uploadCleanup`
  e `http/sseTokens` (somente leitura de estado). `routes/health` depende de
  `http/metrics`; `routes.js` injeta `isShuttingDown` do `lifecycle` (getter) em
  `createHealthRouter`, sem ciclo (`lifecycle` não importa `routes`). `http/shutdown`
  passa a usar `utils/logger` como `log` padrão (injetável). Robustez: `utils/atomicWrite`
  é base (só builtins) usada por `whatsapp/persistence`; `whatsapp/contactsBatch` depende
  de `globalDirectory` + `state` e é consumido por `routes/chats`,
  `evolution/findContactsHelper`, `evolution/chats` e `whatsapp/identities` (sem ciclo).
  `globalDirectory` não importa `whatsapp/*`. O ciclo `connection ↔ connectionHandler`
  já existia em `main` (require lazy no handler; não é regressão).
- **P2-2**: `utils/onWhatsAppCache` depende só de `utils/memoryCache` (base) e é
  consumido por `http/jid`, `routes/chats`, `evolution/chats`, `evolution/findContactsHelper`
  e `whatsapp/lifecycle` — mantém `src/http/*` fora de dependência de domínio. `http/rateLimit`
  e `http/securityHeaders` dependem só de pacotes externos (`express-rate-limit`/`helmet`) +
  `utils/logger` (sem domínio). `globalDirectorySchema` é base usada apenas por
  `globalDirectory` (sem ciclo). `app` importa `http/securityHeaders`/`http/rateLimit`.
- **P2-3**: `src/services/*` é uma camada de domínio SEM estado e SEM fachada: `context` é
  base (não importa nada interno além de si), `messaging`/`presence`/`contacts` dependem
  apenas de `builtins`/`services/context` e recebem `socket`/`whatsapp`/`store` **por
  injeção**. As rotas (`routes/messages`, `routes/presence`, `routes/chats`) e a camada
  Evolution (`evolution/messages`, `evolution/chats`) importam `services/*` — fluxo de
  dependência one-way `routes|evolution → services → (builtins)`. Nenhum `services/*`
  importa `routes/*`, `evolution/*`, a fachada `src/whatsapp.js` ou `whatsapp/*`, portanto
  não há ciclos novos (validado por `npm run check:cycles`).

## Segurança P0-1 (identificadores e secrets)

- `src/utils/ssrf.js` e `src/utils/uploadCleanup.js` são bases sem dependências internas.
  Dependem deles: `src/http/uploads.js` (de `uploadCleanup`), `src/whatsapp/webhooks.js`,
  `src/routes/messages.js` (indireto via `http/uploads`), `src/routes/statuses.js`,
  `src/routes/sessions.js`, `src/evolution/messages.js`, `src/evolution/statuses.js`,
  `src/evolution/webhooks.js` e `src/server.js` (sem ciclos; `utils/*` não importa nada de
  `http`/`whatsapp`/`routes`/`evolution`).
- `src/utils/sessionId.js` é a base sem dependências internas: valida `sessionId`/`instance`/
  `instanceName` com `^[a-zA-Z0-9_-]{1,64}$` e oferece `resolveInsideBase` para contenção de
  caminhos. Dependem dele: `src/sqliteAuthState.js`, `src/whatsapp/persistence.js`,
  `src/whatsapp/connection.js`, `src/http/middlewares.js` e `src/http/sessionUrlGuard.js`
  (sem ciclos; `utils/*` não importa nada de `whatsapp`/`routes`/`evolution`).
- Defesa em três camadas: guard de URL no agregador (`createUrlGuardSessionId`, via
  `router.use` em `src/routes.js`/`src/evolutionRoutes.js`), validação no handler
  (`validateSessionParam`/`validateInstanceParam`, `createRequireConnection`) e validação
  no domínio (`assertValidSessionId`, SQLite, labels). Identificador inválido → HTTP 400 com
  `{ error }` sem stacktrace e sem tocar no filesystem.
- Express 5 não decodifica `req.url` em middlewares de `app.use`; por isso o guard usa
  `req.originalUrl`/`req.baseUrl`. Formas normalizadas pelo roteador (`/../x`, `/./x`) caem
  em 404 antes de qualquer handler — nunca executam código de domínio.
- `src/routes/valueRoutes.js` e `src/evolution/valueRoutes.js` são montados apenas em
  `src/server.js` (raiz, fora de `/api`) para aplicar a mesma validação; não são exportados
  por `src/routes`/`src/evolutionRoutes`, portanto o snapshot de contrato não muda.
- `GET /api/sessions` (`getAllSessions`) retorna apenas `webhookUrl` + `hasSecret: boolean`;
  o `secret` continua salvo e usado para assinar webhooks (`getWebhookSecret`), mas nunca é
  serializado em listagens.

## Segurança P0-2 (SSRF, limites de payload/upload e cleanup de disco)

- **Anti-SSRF** (`src/utils/ssrf.js`): apenas `http:`/`https:`; DNS resolvido com
  `dns.promises.lookup(host, { all: true })` e **todos** os IPs validados (IPv4, IPv6,
  IPv4-mapped `::ffff:x.y.z.w` e IPv4-compat embutido).
  - Metadata de cloud bloqueada **sempre** (qualquer modo): `169.254.0.0/16` (inclui
    `169.254.169.254`), `0.0.0.0/8`, `fe80::/10`, `fd00:ec2::254` e
    `metadata.google.internal`.
  - Modo mídia (`assertSafeExternalUrl`/`downloadSafeBuffer`): bloqueia também loopback
    (`127.0.0.0/8`, `::1`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT
    (`100.64/10`), ULA (`fc00::/7`) e multicast/reservado. Redirects são seguidos
    manualmente (`maxRedirects: 0`) até 3 saltos, revalidando URL+DNS de cada destino;
    timeout `MEDIA_DOWNLOAD_TIMEOUT_MS` (20s) e `maxContentLength`/`maxBodyLength`
    `MEDIA_DOWNLOAD_MAX_BYTES` (50MB).
  - Modo webhook (`assertSafeWebhookUrl`): metadata continua bloqueada mesmo em allowlist;
    loopback/privados permitidos quando o hostname/IP está em `WEBHOOK_ALLOWED_HOSTS`
    (CSV, case-insensitive). `sendWebhook` revalida cada destino e usa `maxRedirects: 0`
    (até 3 saltos) com timeout de 10s; URL bloqueada não é reenviada (sem retry).
  - Downloads por URL externa usam o helper em `src/routes/statuses.js` e
    `src/evolution/messages.js`/`statuses.js`. Cadastro de webhook valida antes de salvar
    em `POST /:sessionId/webhook` e `POST /webhook/set/:instance` (400 se proibida).
- **Limites**: multer em `src/http/uploads.js` (`limits { fileSize: UPLOAD_MAX_BYTES,
  files: 1 }`); `express.json`/`urlencoded` usam `JSON_BODY_LIMIT` (padrão `25mb`, compatível
  com base64 da Evolution API). `uploadErrorHandler` converte `LIMIT_FILE_SIZE` em HTTP 413 JSON.
- **Ordem**: todas as rotas com upload usam `validateSessionParam, requireConnection,
  uploadSingle('file')` — sessão inexistente/desconectada responde 404/503 sem gravar arquivo.
- **Cleanup**: handlers de upload removem `req.file?.path` em `finally`
  (`cleanupRequestUploads`, ignora `ENOENT`); `uploadSingle` mantém rede de segurança em
  `res.on('finish'/'close')`. GC de órfãos (`startUploadsGc`) roda no boot e periodicamente
  (`setInterval(...).unref()`), removendo arquivos de `UPLOADS_DIR` mais antigos que
  `UPLOAD_ORPHAN_TTL_MS` (1h); desativado quando `NODE_ENV=test`.

## Segurança P0-3 (CORS, API key fail-closed, SSE e mounts)

- **CORS** (`src/http/cors.js`): `CORS_ORIGINS` é lido a cada requisição (CSV de
  origens exatas, com `trim` e remoção de vazios). Requisições sem header `Origin`
  (PHP/Laravel, cURL, healthchecks) são sempre aceitas. Com allowlist, apenas as
  origens listadas recebem cabeçalhos CORS. Sem `CORS_ORIGINS`:
  `NODE_ENV=production` bloqueia cross-origin desconhecido e libera same-origin;
  dev/teste permanece permissivo. O boot em produção sem allowlist emite
  `console.warn` orientando configurar `CORS_ORIGINS`.
- **API key fail-closed** (`src/apiKeyAuth.js`): variáveis `API_KEYS` e `API_KEY`
  (CSV). Em `NODE_ENV=production` sem nenhuma chave, todas as rotas de API
  respondem HTTP 503 JSON (configuração ausente) e o boot loga erro crítico.
  Em dev/teste, sem chave a API continua aberta. Headers aceitos:
  `x-api-key`, `apikey` e `Authorization: Bearer <key>`.
- **SSE sem quebrar o EventSource** (`src/routes/sse.js` + `src/http/sseTokens.js`):
  `POST /api/sse-token` (auth explícita via `apiKeyAuth` na própria rota) emite
  um token aleatório de 32 bytes, uso único, TTL 60s e limpeza lazy. O stream
  `/api/atendimento-events/stream` aceita somente header de API key ou
  `?sseToken=<token>`; a API key permanente nunca é aceita na query string.
  Tokens expirados/usados → HTTP 401; produção sem chave → HTTP 503.
- **Gate único de autenticação** (`src/http/mounts.js`, chamado por `src/app.js`):
  `/health`, `/docs` e `public/` ficam antes do middleware; depois dele são
  registrados, na ordem histórica, espelhos de raiz P0-1
  (`valueRoutes`/`evolutionValueRoutes`), `app.use('/api', routes)`,
  `app.use(evolutionRoutes)` e `app.use('/api', evolutionRoutes)`. Assim
  `apiKeyAuth` roda uma única vez por requisição (sem dupla execução em mounts
  encadeados) e protege nativas, Evolution e raiz. As únicas exceções ao gate
  são o stream (`header ou token efêmero`) e `POST /api/sse-token` (que aplica
  `apiKeyAuth()` explicitamente na própria rota), ambos com auth própria.
  Nenhum prefixo/rota de cliente foi removido.
- **Painel** (`public/index.html`): a API key pode ser configurada no botão
  “🔑 API Key” (localStorage) e é injetada em todas as chamadas via `x-api-key`.
  Antes de abrir o `EventSource`, o painel solicita `POST /api/sse-token` e usa
  `?sseToken=...`; se o backend não exigir chave/estiver em dev, o fallback sem
  token mantém a conexão funcionando. Cada reconexão pede um novo token.

## Estabilidade P1-1 (SQLite WAL, reset vs delete, shutdown gracioso)

- **SQLite WAL** (`src/utils/sqlite.js`): toda conexão `better-sqlite3` de auth
  (`sqliteAuthState`) e do `globalDirectory` aplica `journal_mode = WAL`,
  `synchronous = NORMAL` e `busy_timeout = 5000` via `applyStandardPragmas`. O
  encerramento usa `checkpointAndClose` (`wal_checkpoint(TRUNCATE)` + `close()`,
  tolerante a banco já fechado). `sqliteAuthState` expõe `close()`/`closeDb()`;
  `globalDirectory` expõe `closeGlobalDirectory()`.
- **`resetSession` vs `deleteSession`** (`src/whatsapp/lifecycle.js`): ambos fecham
  socket + SQLite (`.db`, `-wal`, `-shm`) e limpam o estado em memória. `reset`
  (usado em `loggedOut`/401) **preserva** `webhooks.json`, `session_settings.json`
  e `labels_<id>.json`; `delete` (exclusão definitiva, `DELETE /:sessionId/session`
  e `DELETE /instance/delete/:instance`) remove também esses dados via
  `persistence.resetSessionData`. Identificadores inválidos rejeitam antes de I/O.
- **Shutdown gracioso** (`src/http/shutdown.js` + `src/http/sseClients.js`): ao
  receber `SIGINT`/`SIGTERM` (idempotente) marca `isShuttingDown` (consultado pelo
  `connectionHandler` para não reconectar), para o GC de uploads e timers de
  reconexão, encerra SSE ativos, `server.close()`, fecha sockets Baileys sem reset,
  faz checkpoint+close dos SQLite e arma timeout de ~10s (`.unref()`) que força
  `exit(1)`; saída normal `exit(0)`. `ecosystem.config.js` usa `kill_timeout: 15000`.
- **Testes**: `tests/stability.p11.test.js` usa apenas diretórios temporários
  (`fs.mkdtempSync(os.tmpdir())`) e redireciona `state.BASE_DIR`,
  `WEBHOOKS_FILE`/`SESSION_SETTINGS_FILE` antes de carregar `persistence`.

## Estabilidade P1-2 (fila de webhooks em memória, concorrência, retry e métricas)

- **Fila em memória** (`src/whatsapp/webhookQueue.js`, helpers em
  `webhookQueueHelpers.js`, métricas em `webhookQueueMetrics.js`): a fila não usa
  SQLite (sem DLQ nesta fase). Configuração por env com defaults seguros:
  `WEBHOOK_MAX_CONCURRENCY` (8), `WEBHOOK_MAX_QUEUE_SIZE` (500),
  `WEBHOOK_TIMEOUT_MS` (10000), `WEBHOOK_MAX_RETRIES` (3), `WEBHOOK_RETRY_BASE_MS`
  (1000). `WEBHOOK_FALLBACK_*`/`WEBHOOK_SECRET*`/`WEBHOOK_ALLOWED_HOSTS` seguem como na P0-2.
- **Concorrência**: no máximo `WEBHOOK_MAX_CONCURRENCY` envios em voo; o restante
  aguarda em memória. Ao atingir `WEBHOOK_MAX_QUEUE_SIZE`, o item excedente é
  descartado e incrementa `dropped` (log `warn` estruturado), evitando OOM quando o
  destino está fora do ar.
- **Timeout por tentativa**: `AbortController` + `WEBHOOK_TIMEOUT_MS`; o `AbortSignal`
  é propagado ao `postWebhook`/fetch. Timeout é tratado como `AbortError` transitório.
- **Retry inteligente**: backoff exponencial `base * 2^(attempt-1)` com jitter de
  0-30% e teto de 30s. Retenta apenas erros transitórios (falha de rede, timeout,
  HTTP `408`/`429`/`5xx`). NÃO retenta 4xx permanentes nem bloqueios SSRF
  (`code` iniciado em `SSRF_`).
- **Shutdown**: `stop()`/`shutdownWebhookQueue()` cancela timers de retry pendentes
  (todos com `.unref()`), limpa a fila e para de despachar novos itens; é integrado
  ao `createGracefulShutdown` via `stopWebhookQueue` (instalado em `server.js` e no
  handler padrão de `lifecycle.js`).
- **Métricas** (`getWebhookMetrics(sessionId?)`): contadores `enqueued`, `delivered`,
  `failed`, `retried`, `dropped`; gauges `active`/`queued`; últimos eventos
  `lastDeliveryAt`, `lastErrorAt`, `lastError` (curto, sem secrets/URLs) e
  `lastLatencyMs`. Globais e por `sessionId`. `resetWebhookMetrics()` zera tudo;
  `deleteSession(sessionId)` limpa as métricas da sessão (`clearWebhookSession`).
- **Integração** (`src/whatsapp/webhooks.js`): `sendWebhook` mantém assinatura e
  assinatura HMAC (`buildWebhookHeaders`), payload (`{ sessionId, event, data }`),
  headers e validação anti-SSRF inalterados; apenas passa a enfileirar e resolve
  `true`/`false` (nunca rejeita). `postWebhook` continua exportado e aceita
  `AbortSignal`. O contrato HTTP (ex.: `EvolutionApiService.php`) não muda.
- **Testes**: `tests/webhooks.p12.test.js` usa servidores HTTP efêmeros
  (`http.createServer` na porta 0) e filas criadas em memória; cobre concorrência,
  backoff+jitter, sem-retry em 400/404/SSRF, timeout, limite de fila, `stop()` e
  coerência das métricas. Não toca em `webhooks.json`/`.db`/arquivos de produção.

## Observabilidade P1-3 (health, métricas, logs e prevenção de leaks)

- **Liveness** (`GET /health`, público, `src/app.js` + `buildLivenessBody` em
  `src/routes/health.js`): mantém o contrato histórico `{ success, status,
  apiKeyRequired }` e adiciona `uptimeSec`/`timestamp`. Durante o desligamento
  (`lifecycle.isShuttingDown`) responde **HTTP 503** com `status: "shutting_down"`,
  `success: false`. Sem dados sensíveis (sem sessões/chaves).
- **Observabilidade autenticada** (`GET /api/metrics`, `src/routes/health.js` +
  `src/http/metrics.js`): montada em `src/routes.js` logo após o guard de
  identificador, portanto **protegida pelo gate único `apiKeyAuth`** (401 sem chave;
  503 fail-closed em produção sem chave). Retorna JSON enxuto e sem secrets:
  `status`, `uptimeSec`, `pid`, `nodeVersion`, `memory`
  (`rssMb`/`heapUsedMb`/`heapTotalMb`/`externalMb`), `sessions`
  (`total`/`connected`/`connecting`/`disconnected` + `detailed` por estado interno,
  sem identificadores), `sse` (`activeClients` de `http/sseClients`), `webhooks`
  (saída de `getWebhookMetrics`, sanitizada) e `uploads` (`configured`/`mtimeMs` via
  `statSync`, sem `readdir` pesado por requisição).
- **Logger** (`src/utils/logger.js`): sem dependências externas; `LOG_LEVEL`
  (`debug/info/warn/error/silent`, default `info`) e `LOG_FORMAT` (`json`/`text`;
  default `json` em produção, `text` fora). Redação automática de campos sensíveis
  (`secret`, `apikey`, `authorization`, `token`, `password` + variações camelCase/
  snake_case) em metadados e strings soltas (ex.: `Bearer ...`). `createLogger` aceita
  `env`/`sink`/`now` injetáveis.
- **Correlação** (`src/http/requestContext.js`): `X-Request-Id` lido (sanitizado,
  só `[A-Za-z0-9._-]{1,128}`) ou `crypto.randomUUID()`; devolvido na resposta; log
  `http_request` (`method`/`path` sem query/`status`/`durationMs`) em `res.on('finish')`.
  Com `LOG_LEVEL=silent` não há ruído, mas o header continua presente.
- **Prevenção de leaks** (`src/utils/memoryCache.js`): `createBoundedCache` impõe
  cap (eviction LRU) + TTL opcional + `sweep`. Aplicado em:
  `deliveredMessageIds` (cap 5000, TTL 2min — substitui o `setTimeout` por mensagem),
  `pendingDeliveryAcks` (cap 2000), `groupCache` por sessão (cap
  `GROUP_CACHE_MAX_ENTRIES`, default 500, TTL 5min) e `store.statusReceipts` (máx.
  500 statuses / 1000 leitores por status via `pruneStatusReceipts`). `sseTokens`
  já tinha TTL/limpeza lazy; ganhou limpeza por sessão. Um `setInterval(...unref())`
  (`startMemoryCacheSweep`) varre os TTLs e é parado no shutdown (`stopTimers`).
  `deleteSession`/`resetSession` limpam resíduos da sessão em memória
  (`clearSessionMemoryState`: ACKs/entregas, métricas de webhook, tokens SSE).
- **`sqliteAuthState`**: `keys.set` já agrupava upserts/deletes em
  `db.transaction(...)` (transação better-sqlite3); nenhuma mudança de schema/formato
  foi necessária — validado por teste de lote em banco temporário.
- **Testes**: `tests/observability.p13.test.js` (porta 0, sqlite em memória,
  `UPLOADS_DIR` temporário, `LOG_LEVEL=silent`): auth/estrutura de `/api/metrics`
  (sem vazar `secret`/`apikey`), liveness 503 durante shutdown, `X-Request-Id`
  gerado/propagado/sanitizado, `LOG_LEVEL`/redação do logger, cap/TTL dos caches,
  `deleteSession` sem resíduos e `keys.set` em lote em banco temporário.


## Robustez P1-3 (escrita atômica, fila/serialização, batch e poda)

Complementa a seção de observabilidade acima (mesma fase, itens de robustez).

- **Escrita atômica serializada** (`src/utils/atomicWrite.js`, sem deps internas):
  `writeFileAtomic`/`writeFileAtomicAsync`/`writeFileAtomicSync` gravam em arquivo
  temporário **no mesmo diretório** (`.nome.tmp-*`), `fsync` e `rename` atômico sobre
  o destino; falhas removem o temporário e são propagadas sem travar a fila.
  `mutateJsonFile(path, mutator)` faz **leitura-modificação-escrita dentro da fila**
  do caminho (evita last-writer-wins em mutações concorrentes). `removeFileSerialized`
  compartilha a mesma fila. `getPendingWriteCount()` é só diagnóstico/testes.
- **`persistence`** (`src/whatsapp/persistence.js`): `webhooks.json`,
  `session_settings.json` e `labels_<id>.json` passam por `writeFileAtomic`/
  `mutateJsonFile`/`removeFileSerialized`; formato persistido continua
  `JSON.stringify(data, null, 2)`. `setWebhook`/`deleteWebhook`/`setSessionSetting`
  usam mutação serializada; `setButtonSettings` mantém retorno síncrono e grava em
  segundo plano; `resetSessionData` virou **async** (aguarda a fila) e
  `deleteSession` (`lifecycle`) faz `await`. Contrato HTTP/exports inalterados.
- **Boot auto-connect com limite** (`src/server.js`): `BOOT_CONNECT_CONCURRENCY`
  (default **2**, máximo 3) e `BOOT_CONNECT_STAGGER_MS` (default 750). Sessões salvas
  são conectadas por workers limitados; falha de uma não impede as demais.
- **Resolução em lote / sem N+1** (`src/whatsapp/contactsBatch.js`,
  `src/globalDirectory.js` → `getIdentitiesByPhones`): `/contacts` (rotas nativas e
  Evolution `findContactsHelper`), `findChats`/`whatsappNumbers` (`evolution/chats.js`)
  e `findGlobalPushName` usam **busca em lote** (placeholders `IN` em blocos ≤ 500,
  cache de statements) + fallback fuzzy BR em lote. PushName de fallback usa índice
  em memória `jid -> { pushName, name }` construído em UMA varredura por chamada,
  com cap `PUSHNAME_INDEX_MAX_ENTRIES` (default 50000) e eviction por ausência
  (não remove entradas já indexadas). `findGlobalPushNameFast` mantém a precedência
  histórica (diretório → `me` → mensagens → contatos) sem varrer todo o histórico
  por JID. `identities.findGlobalPushName` delega a ele (mesmo retorno `string|null`).
- **statusReceipts**: `pruneStatuses` poda `statusReceipts` na mesma passada —
  remove leitores de statuses expirados/descartados (TTL 24h + cap) e aplica
  `STATUS_RECEIPTS_MAX_KEYS`/`STATUS_RECEIPTS_MAX_PER_STATUS`.
- **deliveredMessageIds**: TTL por entrada é válido mesmo sem TTL global no
  `createBoundedCache` (`defaultNow` dinâmico; expiração na leitura e no sweep
  único `startMemoryCacheSweep`, parado no shutdown) — sem `setTimeout` por ACK.
- **Regras de dependência**: `utils/atomicWrite` e `utils/memoryCache` são bases
  (só builtins); `whatsapp/contactsBatch` depende de `state` (puro) + `globalDirectory`
  e é consumido por `routes/chats`, `evolution/findContactsHelper`, `evolution/chats`
  e `whatsapp/identities` (sem ciclos novos; o ciclo lazy
  `connection ↔ connectionHandler` já existia em `main` e é resolvido por `require`
  dentro do handler).
- **Testes**: `tests/p13.robustez.test.js` (sqlite em memória, `BASE_DIR`/
  `WEBHOOKS_FILE`/`SESSION_SETTINGS_FILE`/`UPLOADS_DIR` temporários, `LOG_LEVEL=silent`):
  escrita atômica sem temporários, serialização de escritas concorrentes,
  `mutateJsonFile` sem perda de atualização, persistência round-trip, fila de
  webhooks com concorrência limitada/retry/backoff+jitter, poda de `statusReceipts`,
  TTL/`sweep` de `deliveredMessageIds`, timer único de sweep e busca em lote de
  identidades/pushName (uma consulta, sem `resolveIdentity` por item).


## Validação de borda P2-1

- **Camada de validação** (`src/http/validation*.js`, sem dependências externas — não há
  `zod` no projeto): `ValidationCollector` acumula erros por campo e `respond(res)` devolve
  HTTP 400 com o envelope unificado `{ status: 'ERROR', error, code, details: [{ field, message }] }`.
  `status` preserva o contrato Evolution, `error` o contrato nativo; `code` (`VALIDATION_ERROR`,
  `BATCH_TOO_LARGE`) é aditivo. Ao mascarar campos de conteúdo (`text`, `message`, `audio`, ...)
  como `input`, o payload nunca reflete o valor enviado (evita PII/reflexão).
- **Normalização defensiva** (`validationValues.js` + `http/jid.js`): `number`, `phone`,
  `remoteJid`, `chat`, `jid`, `labelId`, `messageId` e `participants` aceitam string, número
  ou JID; `null`/`undefined`/objeto/array são rejeitados ou descartados e jamais viram
  `"null"`, `"[object Object]"` ou disparam `TypeError` em `.replace`/`.includes`/`.startsWith`.
  Arrays mistos (`participants`, `numbers`, `values`) filtram itens inválidos.
- **Limites configuráveis** (`validationLimits.js`): `typingDelay`/`delay` (`TYPING_DELAY_*_MS`,
  default 0–15000 ms), `duration` de presença (`PRESENCE_DURATION_*_MS`, default 0–15000 ms),
  lote de `/directory/sync-crm` (`DIRECTORY_SYNC_MAX_ITEMS`, default 5000) e `participants`
  (`GROUP_PARTICIPANTS_MAX_ITEMS`, default 5000). Lote acima do teto → 400 `BATCH_TOO_LARGE`.
- **Compatibilidade preservada**: contratos de sucesso idênticos (mesmos códigos, campos e
  formas); mensagens legadas de campos ausentes em `messages/text` (`{ error: 'Faltando "number"
  ou "message".' }`) e o comportamento de `delay` não numérico em `sendText` (tratado como 0)
  continuam iguais. O snapshot de contrato permanece 73 rotas nativas / 41 Evolution / 42
  exports de `whatsapp` — só se moveram handlers (`presence`, `sendButtons`, `findMessages`,
  `contacts/save-device`) sem alterar ordem de montagem.
- **Testes** (`tests/p21.validacao-borda.test.js`): entradas inválidas → 400, `number`/
  `participants` atípicos, clamping/rejeição de delay e limite de lote, com `better-sqlite3`
  em memória e `UPLOADS_DIR` no `os.tmpdir()` (não tocam em dados de produção).

## Segurança perimetral, cache e resiliência P2-2

- **Cabeçalhos de segurança** (`src/app.js` + `src/http/securityHeaders.js`, `helmet`):
  CSP completa só em HTML (`/docs`, `/`, `*.html`), compatível com `<style>`/`<script>` inline e
  Google Fonts; `X-Content-Type-Options: nosniff`, `x-powered-by` removido. API JSON e SSE
  recebem apenas headers leves (sem CSP) — não quebra `EvolutionApiService.php`/Laravel/EventSource.
- **Rate limiting** (`src/http/rateLimit.js`, `express-rate-limit`): presets `auth` (sse-token),
  `session` (start/logout/delete e instância create/connect/logout/delete), `bulk` (sendText/
  sendMedia/forward/sendStatus/sendButtons) e `sync` (`/directory/sync-crm`). Aplicado APÓS
  validação/autenticação, preservando 401/400/404. Excedeu → HTTP 429 `{ success:false, error,
  code:'RATE_LIMITED', retryAfter }` + `Retry-After`. IP real via `trust proxy` (`TRUST_PROXY`).
- **Limite SSE** (`src/http/sseClients.js` + `src/routes/sse.js`): `SSE_MAX_CLIENTS` (default 50);
  excedeu → 429 `SSE_MAX_CLIENTS` antes de abrir o stream. Conexões liberadas de forma idempotente
  no `close`/`finish` (sem vazamento de listeners/sockets).
- **Cache `onWhatsApp`** (`src/utils/onWhatsAppCache.js`): TTL curto (`ONWHATSAPP_CACHE_TTL_MS`,
  default 15min) + LRU (`ONWHATSAPP_CACHE_MAX_ENTRIES`, default 5000), chave por número normalizado,
  coalescing por socket (WeakMap), erros não cacheados. Usado em `http/jid.resolveJid`,
  `routes/chats` (check-number/profile), `evolution/chats` e `evolution/findContactsHelper`.
- **Persistência de `labelAssocs`** (`src/whatsapp/persistence.js` + `store.js`): arquivo separado
  `label_assocs_<id>.json` (atômico/serializado via `utils/atomicWrite`), carregado no `createStore`
  e regravado a cada `labels.association`; removido no `deleteSession`/`resetSessionData`.
- **Índices do diretório global** (`src/globalDirectorySchema.js` + `globalDirectory.js`):
  `applySchema` idempotente adiciona `phone_last8` em `lid_pn_map` (migração transacional) e o
  índice `idx_lid_pn_map_last8`; a busca fuzzy por último-8 passou de `SCAN` (table scan) para
  `SEARCH ... USING INDEX`, validado por `EXPLAIN QUERY PLAN` em banco temporário.
- **Compatibilidade**: nenhuma rota/exports mudou (snapshot 73/41/42 intacto); respostas de sucesso
  idênticas. **Testes** (`tests/p22.seguranca-cache.test.js`): helmet, rate limit 429, limite SSE,
  hit/TTL/LRU/coalescing/erro do cache, persistência concorrente de labelAssocs e índices/plano,
  com `better-sqlite3` em memória e diretórios `os.tmpdir()`.

## Service Layer Compartilhado, testes e DX P2-3

- **Motivação**: rotas nativas (`src/routes/*`) e camada Evolution (`src/evolution/*`)
  duplicavam a montagem de conteúdo Baileys (texto, mídia, áudio, localização, contato,
  enquete, reação, leitura), o envio de presença e a cascata de resolução de identidade
  (nome/pushName). A P2-3 extrai essa regra comum para `src/services/*` (sem estado) e
  reduz `routes/*`/`evolution/*` a **adaptadores finos de transporte** (validação do
  contrato específico + chamada ao service + serialização no formato de cada API).
- **`services/context.js`**: `createContext(whatsapp, sessionId)` resolve
  `{ sessionId, whatsapp, socket, store }`. A fachada é **injetada pelo adapter**
  (nunca importada pelo service), evitando ciclos e permitindo testes com socket mock.
- **`services/messaging.js`**: funções de envio + helpers puros (`buildMediaPayload`,
  `extractMediaInput`, `resolveQuoted`, `stripBase64Prefix`, `buildVCard`). As
  **diferenças históricas** entre as camadas são preservadas por opções:
  - mídia: nativa inclui `mimetype` em image/video (`includeMediaMimetype: true`); Evolution
    NÃO inclui (comportamento anterior);
  - áudio: nativa usa o mimetype informado + `ptt` opcional; Evolution `sendMedia` fixa
    `audio/ogg` e `sendWhatsAppAudio` fixa `audio/mp4 + ptt` (`audioMp4Ptt`);
  - citação (quoted): nativa resolve via `findMessageById` (exige `.message`); Evolution via
    `resolveQuotedOption`/store — ambos validam que a mensagem exista.
- **`services/presence.js`**: `sendPresence` + `schedulePause` (agenda `paused`, devolve
  `cancel`) + `pauseWithDelay` (modo síncrono `wait`). A nativa mantém o `elapsedMs` e o
  modo `wait`; a Evolution responde imediatamente e agenda o `paused`.
- **`services/contacts.js`**: `resolveContactIdentity` centraliza a cascata
  `contacts → chats → última mensagem inbound → diretório global` antes duplicada em
  `routes/chats` (`profile/:phone`) e `evolution/chats` (`whatsappNumbers`).
- **Contratos preservados**: nenhum path, status HTTP, formato de payload ou export mudou.
  Snapshot de contrato segue **73 rotas nativas / 41 Evolution / 42 exports de `whatsapp`**.
  A nativa continua devolvendo `{ success, resolvedJid, result }` / `{ status: 'SUCCESS' }`;
  a Evolution devolve o resultado cru. Validação P2-1 e rate limit P2-2 inalterados.
- **Testes** (`tests/p23.services-integracao.test.js`): app Express efêmero (porta 0, sem
  `supertest` — `supertest` não está no `package.json`, usa-se `fetch` nativo) montando
  `src/routes` + `src/evolutionRoutes` sobre um **único socket Baileys mockado**; prova
  a **equivalência de efeitos** (mesmos `sendMessage`/`sendPresenceUpdate`/`readMessages`)
  e a **fidelidade dos contratos** (texto, mídia/áudio, localização, contato, enquete,
  reação/leitura, presença `wait`×agendado, identidade `profile`×`whatsappNumbers`,
  400/422 nativa×Evolution). Cobre também unidades puras dos services. Isolamento com
  `better-sqlite3` em memória, `BASE_DIR`/`UPLOADS_DIR` em `os.tmpdir()` (limpos no `after`).
- **DX / governança** (`package.json` + `.github/workflows/ci.yml` + `scripts/check-cycles.js`):
  - `npm run check` = `node --check` em todos os `.js` de `src/` e `tests/`;
  - `npm run check:cycles` = detector de ciclos (`scripts/check-cycles.js`, sem deps) que
    ignora ciclos cuja aresta de retorno é `require` **lazy** (o ciclo pré-existente
    `connection ↔ connectionHandler` só aparece com `--strict`) — falha em ciclos de load-time;
  - `npm run ci` encadeia `check` → `check:cycles` → `test:contract` → `test`;
  - `.github/workflows/ci.yml` roda `npm ci` + os passos acima em **Node 20**, sem segredos
    nem dados de produção (testes usam SQLite em memória e diretórios temporários).


  A P0-3 adiciona apenas `POST /sse-token` às rotas nativas (71 → 72); as 71
  rotas anteriores permanecem intactas e na mesma ordem.
- A **P1-3** adiciona apenas `GET /metrics` às rotas nativas (72 → 73), montado após
  o guard de identificador; as 72 rotas anteriores permanecem intactas e na mesma
  ordem. Exports de `whatsapp` não mudam. O `/health` público continua em `src/app.js`
  (fora do snapshot de rotas) e mantém compatibilidade aditiva.
- Validar com `npm run test:contract` antes de concluir qualquer fase.
- `npm test` executa toda a suíte (`node --test tests/*.test.js`): contrato de rotas/exports,
  testes isolados de `src/whatsapp/*` (com mocks), smoke HTTP ponta a ponta
  (`tests/smoke.http.test.js`), que monta um app Express efêmero com `src/routes` +
  `src/evolutionRoutes` (sem importar `server.js`) e valida respostas reais de rotas
  somente-leitura, os testes de segurança P0-1/P0-2/P0-3 (`tests/security.p0*.test.js`),
  de estabilidade P1-1/P1-2 (`tests/stability.p11.test.js`, `tests/webhooks.p12.test.js`),
  de observabilidade P1-3 (`tests/observability.p13.test.js`), de robustez P1-3
  (`tests/p13.robustez.test.js`) e de validação de borda P2-1
  (`tests/p21.validacao-borda.test.js`),
  de segurança perimetral/cache/resiliência P2-2 (`tests/p22.seguranca-cache.test.js`)
  e de integração de contrato da Service Layer P2-3
  (`tests/p23.services-integracao.test.js`).
  Os testes interceptam `better-sqlite3` para um banco em memória e redirecionam
  `UPLOADS_DIR`/`webhooks.json`/`session_settings.json` para diretórios temporários,
  portanto nunca tocam em `global_directory.db`, `webhooks.json`, `session_settings.json`,
  `labels_*.json` ou `uploads/` reais.
