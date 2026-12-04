# Revisão detalhada do projeto `baileys-api` — análise, comparação e atualização

> Revisão estática consolidada em **2026-12-04**, feita sobre `src/`, `Dockerfile`, `docker-compose.yml`, `ecosystem.config.js`, `.dockerignore`, `.gitignore`, `.env.example`, `install.sh`, `generate_docs.js` e os arquivos de dados do diretório.
>
> Metodologia: leitura integral dos 6 módulos de `src/` (≈6.300 linhas), conferência de cada achado no código, `grep` de padrões de risco, inspeção de tamanhos/arquivos em disco e validação das versões instaladas (`node_modules`, `package-lock.json`, `npm view`). Nenhum arquivo de código foi alterado; este documento apenas aponta melhorias.
>
> Este arquivo substitui a versão anterior (revisão do Claude) e registra explicitamente o que foi **confirmado**, o que foi **corrigido** e o que foi **adicionado**.

---

## 0. Comparação com a revisão anterior (Claude)

### 0.1 Itens da revisão anterior que foram confirmados

Todos os itens abaixo foram reconferidos no código atual e continuam válidos (com ajustes de linha quando necessário):

| # | Item | Situação |
|---|---|---|
| 1.1 | Mount duplicado/inconsistente de `evolutionRoutes` | Confirmado (com nuance na §2.4) |
| 1.2 | `requireConnection` chama `getSocket` e descarta o resultado | Confirmado (`src/routes.js:40`) |
| 1.3 | Estado `paused`/`disconnected` inconsistente nas rotas | Confirmado |
| 1.4 | `resetSession` fire-and-forget no handler de `connection.update` | Confirmado (`src/whatsapp.js:1208-1211`) |
| 1.5 | WAL do diretório global sem checkpoint | Confirmado (agora ~57 MB de WAL para ~3,2 MB de DB) |
| 1.6 | Reconexão pausada sem reativação/alerta | Confirmado (`src/whatsapp.js:1192-1194`) |
| 1.7 | Escrita síncrona de arquivos de estado | Confirmado (`src/whatsapp.js:200,261,293,377`) |
| 1.8 | Concorrência de escrita em JSON sem lock atômico | Confirmado |
| 1.9 | Timers por mensagem (`deliveredMessageIds`/`pendingDeliveryAcks`) | Confirmado |
| 1.10 | `better-sqlite3` síncrono no caminho quente | Confirmado |
| 2.1 | Path traversal via `:sessionId`/`:instance` | Confirmado e **elevado de severidade** (ver §2.1) |
| 2.2 | CORS aberto + API key fail-open | Confirmado |
| 2.3 | Upload sem limites + JSON de 100 MB | Confirmado |
| 2.4 | Segredos/dados sensíveis e `COPY . .` | Confirmado e **complementado** (ver §0.2) |
| 2.5 | SSE `/atendimento-events/emit` público na prática | Confirmado |
| 3.1 | Sem `uncaughtException`/`unhandledRejection` | Confirmado |
| 3.2 | `listen` sem tratamento e shutdown HTTP incompleto | Confirmado |
| 3.3 | Auto-conexão de todas as sessões sem limite | Confirmado |
| 3.4 | Webhooks sem fila/limite de concorrência | Confirmado |
| 3.5 | `npm test` inexistente | Confirmado |
| 3.6 | Anti-padrões de Docker | Confirmado |
| 3.7 | `.bak` e backups pesados no diretório | Confirmado |
| 3.8 | `install.sh` com `curl \| bash` | Confirmado |
| 4.1 | Monólitos `whatsapp.js`/`routes.js`/`evolutionRoutes.js` | Confirmado |
| 4.2 | Duplicação entre as duas camadas de rotas | Confirmado |
| 4.3 | Validação de entrada inconsistente | Confirmado e ampliado (§5.3) |
| 4.4 | Tratamento de erro repetido + `DEBUG-RECV` com PII | Confirmado |
| 4.5 | Magic numbers espalhados | Confirmado |
| 4.6 | Sem TypeScript/JSDoc nas fronteiras | Confirmado |
| 4.7 | Baileys em RC com range `^` | Confirmado |
| 4.8 | Documentação duplicada/gerada de forma acoplada | Confirmado |
| 5.1 | SQLite global singleton impede cluster | Confirmado |
| 5.2 | `searchIdentities` com `LIKE '%termo%'` e N+1 | Confirmado |
| 5.3 | `getIdentityByLast8Prefix` heurístico | Confirmado |
| 5.4 | Mensagens como JSON reescritas por inteiro | Confirmado |

### 0.2 Correções à revisão anterior

1. **`cors` não está em versão inexistente.** A revisão anterior dizia que a última publicada seria `2.8.5` e que `^2.8.6` poderia quebrar `npm ci`. Verificação atual: `npm view cors version` retorna **2.8.6** e o `package-lock.json` resolve `cors-2.8.6.tgz` corretamente. Portanto **esse risco específico não existe hoje**. Ainda assim, recomenda-se fixar versões exatas (§6.7).
2. **O mount raiz de `evolutionRoutes` não “captura” `GET /` nem colide com o `express.static`.** O `express.Router` só trata rotas que casam e chama `next()` caso contrário; o `express.static` é montado antes (`src/server.js:25`). O problema real é outro: (a) a mesma camada é exposta em **dois prefixos** (raiz e `/api`), (b) o mount `/api` **depende da ordem** do middleware da linha 44 para ficar autenticado, e (c) `/api` já passa por `requireApiKey` na linha 41, então as rotas Evolution em `/api` passam por **duas** verificações de chave.
3. **O problema do `.dockerignore` é mais concreto do que “garantir”.** O arquivo atual já exclui `auth_info_baileys_*`, `.env`, `webhooks.json`, `labels_*.json` e `uploads/*`, mas **não exclui** `global_directory.db*`, `session_settings.json` nem `*.bak*`. Como o `Dockerfile` faz `COPY . .`, a imagem recebe o `global_directory.db` (~3,2 MB), o `global_directory.db-wal` (~57 MB), o `session_settings.json` e o `src/whatsapp.js.bak-pushname`. Isso é um vazamento real de dados/PII para a imagem.
4. **O WAL citado era 59,6 MB; hoje está ~57 MB.** O achado permanece: o tamanho do WAL é desproporcional ao banco e não há checkpoint periódico nem fechamento do banco global no shutdown.
5. **`getStatus` não “só reconhece connected”.** Ele devolve o estado bruto (`connected`, `reconnecting`, `paused`, `qr_ready`, `disconnected`, `not_found`). O problema é que os **consumidores** (`requireConnection`, `evolutionRoutes.js:120`, `connectionState`) só tratam `connected`/`disconnected` e não expõem `paused` de forma útil.
6. **A severidade do path traversal é maior do que “leitura/exclusão de arquivos”.** Em `deleteSQLiteSession` há `fs.rmSync(legacyDir, { recursive: true, force: true })`; com `sessionId` contendo `../`, é possível apontar para **diretórios arbitrários** (ver §2.1).

### 0.3 Itens novos (não cobertos pela revisão anterior)

| # | Severidade | Achado novo |
|---|---|---|
| N1 | 🔴 Alta | `GET /api/sessions` pode **vazar o secret do webhook** (§2.2) |
| N2 | 🔴 Alta | **SSRF** via URL de webhook e URL de mídia/status (§3.3) |
| N3 | 🟠 Média | `DisconnectReason.restartRequired` (515) não é tratado à parte e consome tentativas/pausa a sessão (§2.9) |
| N4 | 🟠 Média | Contador/observabilidade de `Bad MAC` ausente (§2.10) |
| N5 | 🟠 Média | **Vazamento de arquivos em `uploads/`** quando a validação falha antes do `unlink` (§2.11; evidência: 20 arquivos/4,3 MB) |
| N6 | 🟠 Média | `global_directory.db` **nunca é fechado/checkpointado** no shutdown (§2.8) |
| N7 | 🟠 Média | `statusReceipts` cresce sem limite em memória; `labelAssocs` não é persistido (§5.5) |
| N8 | 🟠 Média | N+1/O(n²) em `/contacts`, `/chat/findContacts` e `/chat/findChats` (§5.1/§5.4) |
| N9 | 🟠 Média | `unhandledRejection` no fallback de botões da camada Evolution (§2.12) |
| N10 | 🟠 Média | `resetSession` não limpa `labels_*`, `webhooks.json` nem `session_settings.json` (§2.13) |
| N11 | 🟡 Baixa | Suposição de que `number` é string em várias rotas (`number.includes`) (§5.3) |
| N12 | 🟡 Baixa | `installStatusStanzaAck` pode não instalar o workaround se `sock.ws` ainda não existir (§4.9) |
| N13 | 🟡 Baixa | Guarda anti-socket-obsoleto falha quando `currentSession.sock` é `null` (§4.10) |
| N14 | 🟡 Baixa | SSE sem limite de clientes e `emit` sem validação de payload (§3.4) |
| N15 | 🟡 Baixa | Sem rate limiting/helmet; brute-force de API key e DoS (§3.5) |
| N16 | 🟡 Baixa | Sem handler 404/erro global no Express (§4.2) |
| N17 | 🟡 Baixa | `/directory/sync-crm` aceita lote ilimitado (§3.8) |
| N18 | 🟡 Baixa | Payload/eventos de webhook não seguem o formato da Evolution API (§4.4) |
| N19 | 🟢 Mínima | `getAllSessions` mistura string e objeto em `webhookUrl` (§5.6) |
| N20 | 🟢 Mínima | `install.sh` instala `build-essential` só condicionalmente (§8) |

---

## 1. Mapa do sistema (métricas reais)

| Arquivo | Linhas | Papel |
|---|---:|---|
| `src/server.js` | 69 | Bootstrap do Express, mounts, auto-conexão |
| `src/routes.js` | 1.848 | API própria (`/api/...`) |
| `src/evolutionRoutes.js` | 1.446 | Compatibilidade Evolution API v2 (raiz e `/api`) |
| `src/whatsapp.js` | 2.217 | Núcleo Baileys (sessões, store, webhooks, status, mídia) |
| `src/sqliteAuthState.js` | 300 | Auth/store por sessão em SQLite (WAL) |
| `src/globalDirectory.js` | 459 | Diretório global de identidades (phone/LID/CRM) |
| `src/apiKeyAuth.js` | 57 | Autenticação opcional por API key |
| `generate_docs.js` | 1.718 | Gerador de `public/docs.html`/`public/index.html` |
| `public/docs.html` | 4.546 | Documentação HTML gerada |
| `public/index.html` | 2.141 | Landing/documentação HTML gerada |
| `API.md` / `README.md` | 1.078 / 366 | Documentação em Markdown |

Os três arquivos principais (`whatsapp`, `routes`, `evolutionRoutes`) somam **≈5.500 linhas** — principal alvo de modularização. O projeto já tem boas práticas: WAL, debounce de store (30 s), reconexão com backoff exponencial + jitter ±20%, cache de versão do WA (6 h), diretório de identidades LID/phone e camada Evolution. O foco abaixo são os gaps remanescentes.

---

## 2. Bugs e riscos de alta severidade

### 2.1 Path traversal por `:sessionId`/`:instance` → leitura, criação e **exclusão arbitrária**
`src/sqliteAuthState.js:14-16, 42, 282-293` monta caminhos **sem validar** o `sessionId`:
```js
const dbPath = path.join(baseDir, `${PREFIX}${sessionId}.db`);          // :15
const legacyDir = path.join(baseDir, `${PREFIX}${sessionId}`);           // :42, :290
...
fs.rmSync(legacyDir, { recursive: true, force: true });                  // :292
```
O `sessionId` vem direto de `req.params.sessionId` (`routes.js`, dezenas de endpoints) e de `req.params.instance` (`evolutionRoutes.js`). Express decodifica `%2F` em `req.params`, então valores com `..`/`/` podem escapar do diretório base.

Impactos concretos:
- `new Database(dbPath)` cria/abre arquivos fora do projeto.
- `deleteSQLiteSession` faz `rmSync` no `.db`, no `-wal`, no `-shm` e, principalmente, em `legacyDir` **recursivamente**. Um `sessionId` como `../../../etc` pode apontar `legacyDir` para um diretório arbitrário.
- `migrateLegacyAuthFolder` (`src/sqliteAuthState.js:41-101`) também faz `fs.rmSync(legacyDir, { recursive: true, force: true })` após migrar — um `POST /:sessionId/start` com traversal pode apagar um diretório arbitrário que contenha `.json`.

**Ação (P0):** validar `sessionId`/`instance` com `^[a-zA-Z0-9_-]{1,64}$` em um middleware único aplicado a todas as rotas (`app.param` ou middleware no topo dos routers) **e** revalidar dentro de `sqliteAuthState` (defesa em profundidade). Rejeitar com `400` antes de qualquer I/O.

### 2.2 `GET /api/sessions` pode vazar o secret do webhook
`src/whatsapp.js:1272-1300`:
```js
const webhooks = getWebhooks();          // entries podem ser string OU { url, secret, signMode, secretHeader }
...
webhookUrl: webhooks[id] || null,        // :1293 devolve o objeto inteiro, inclusive `secret`
```
`setWebhook` (`src/whatsapp.js:218-231`) grava `{ url, secret, signMode, secretHeader }` quando há secret. Logo, `GET /api/sessions` (`routes.js:147`) devolve o objeto cru com o **secret em claro** para qualquer consumidor autenticado (ou não, se a API estiver sem chave). `GET /:sessionId/webhook` está correto (só devolve `hasSecret`/`signMode`), mas `/sessions` não.

**Ação (P0):** em `getAllSessions`, devolver apenas `typeof entry === 'string' ? entry : entry?.url` e nunca o objeto com secret. Idealmente retornar também `hasSecret: true` sem o valor.

### 2.3 SSRF por URL de webhook e URL de mídia/status
- `setWebhook` aceita qualquer URL (`src/whatsapp.js:218-231`) e `sendWebhook` faz `axios.post(url, ...)` (`:350`).
- `routes.js:1579` (`resolveMediaBufferFromRequest`) faz `axios.get(String(url), ...)` para qualquer `http(s)://` recebido no body.
- `evolutionRoutes.js:342,393,1390` fazem `axios.get(media/audio/mediaSource)` sem allowlist.
- Não há bloqueio de IP privado/metadata (`127.0.0.1`, `169.254.169.254`, rede interna) nem limite de tamanho de download (`maxContentLength`/`maxBodyLength`).

Combinado com API key fail-open (§3.1), um atacante pode usar o servidor como proxy para a rede interna e para metadata de cloud, além de esgotar memória com downloads grandes.

**Ação (P0/P1):** validar esquema/host, resolver DNS e bloquear faixas privadas/loopback/link-local, aplicar `maxContentLength` e timeouts, e (para webhooks) permitir allowlist por env (`WEBHOOK_ALLOWED_HOSTS`).

### 2.4 Mount duplicado/inconsistente da camada Evolution
`src/server.js:41-45`:
```js
app.use('/api', requireApiKey, routes);
app.use(requireApiKey, evolutionRoutes);   // raiz, COM auth
app.use('/api', evolutionRoutes);          // /api, SEM auth explícito
```
- A mesma camada é exposta na **raiz** e em **`/api`** (dois prefixos, duas tabelas efetivas).
- O mount `/api` não declara `requireApiKey`; ele só fica protegido porque o middleware da linha 44 roda **antes** para qualquer caminho. Isso é **dependente de ordem**: remover/reordenar a linha 44 deixa `/api/...` da Evolution aberto.
- Em `/api`, as rotas Evolution passam por `requireApiKey` **duas vezes** (linha 41 e linha 44).
- Como `routes` é montado antes em `/api`, padrões como `/:sessionId/...` podem capturar caminhos que o operador esperaria da camada Evolution (ex.: `/api/instance/start` vira sessão `instance`).

**Ação (P0):** escolher um único prefixo. Ex.: manter a compatibilidade na raiz **ou** em `/api`, com `app.use(prefixo, requireApiKey, evolutionRoutes)` e um único mount. Se precisar dos dois, criar mounts explícitos e documentados, ambos com o middleware no próprio mount.

### 2.5 `requireConnection` faz chamada redundante e mascara `paused`
`src/routes.js:33-48` (e cópia em `src/evolutionRoutes.js:8-22`):
```js
const sock = whatsapp.getSocket(sessionId);          // :40 — resultado nunca usado
if (whatsapp.getStatus(sessionId) !== 'connected') { // :41
    return res.status(503).json({ error: `... não está conectada ...` });
}
```
- `getSocket` já lança `Sessão ... não iniciada`; a chamada é redundante e converte um estado legítimo em `404` (`catch` na linha 45).
- Sessão em `reconnecting` ou `paused` devolve `503` genérico; o operador não distingue “conectando” de “desistiu após 8 tentativas”.

**Ação (P1):** remover `getSocket` do middleware (ou usá-lo de fato) e devolver `409`/`503` com `status: 'reconnecting'|'paused'` e dica de ação (`POST /:sessionId/start`).

### 2.6 Estado `paused`/`disconnected` não propagado de forma útil
`src/whatsapp.js:1174-1211`: no `close`, o estado vira `reconnecting` ou `paused`, mas **não há transição para `disconnected`** quando o processo desiste (isso só ocorre no `catch` síncrono `:1240` e no `logout` `:1486`). Consumidores:
- `evolutionRoutes.js:120` só reconecta em `not_found`/`disconnected`; `paused` fica “close” e **não** é retomado por `/instance/connect`.
- `evolutionRoutes.js:146` mapeia qualquer estado não-`connected`/não-`qr_ready` para `close`, perdendo a distinção.

**Ação (P1):** padronizar uma máquina de estados explícita (`connecting`, `qr_ready`, `connected`, `reconnecting`, `paused`, `disconnected`, `not_found`), expor `paused` com motivo/tentativas e permitir que `/instance/connect` retome `paused`.

### 2.7 `resetSession` fire-and-forget e limpeza incompleta
`src/whatsapp.js:1208-1211` chama `resetSession().catch(...)` sem `await` dentro do handler `connection.update`. `resetSession` (`:1490-1518`) chama `logout()` (`:1504`), que pode emitir novo `connection.update` enquanto `sessions[sessionId]` ainda existe parcialmente. O guard `currentSession.sock !== sock` (`:1161`) ajuda, mas há janelas de corrida (ver §4.10).

Além disso, `resetSession` apaga apenas o SQLite (`deleteSQLiteSession`). **Não** remove:
- `labels_<sessionId>.json`;
- a entrada em `webhooks.json` (URL + secret);
- a entrada em `session_settings.json` (modo de botão, `showOnline`).

Reabrir a mesma sessão herda configuração antiga (inclusive secret).

**Ação (P1):** marcar `isResetting`, remover listeners antes do `logout`, aguardar a limpeza e remover também labels/webhook/settings (ou documentar que são preservados de propósito).

### 2.8 WAL sem checkpoint periódico e banco global nunca fechado
Evidência em disco:
```
global_directory.db        3,2 MB
global_directory.db-wal   ~57 MB   ← ~18× o banco
```
`src/globalDirectory.js:15-19` abre o banco no import com WAL, mas **não** define `wal_autocheckpoint`/`journal_size_limit` nem faz checkpoint periódico. `sqliteAuthState` só faz `wal_checkpoint(TRUNCATE)` em `closeDb` (`:197`), e sessões longas nunca fecham. Pior: `gracefulShutdown` (`whatsapp.js:1520-1546`) fecha os bancos de sessão, mas **não fecha `globalDirectory.db`** (o singleton não expõe `close`).

**Ação (P1):**
- `db.pragma('wal_autocheckpoint = 1000')` e `db.pragma('journal_size_limit = ...')` nos dois bancos;
- checkpoint periódico por timer (ex.: 5 min) com `wal_checkpoint(TRUNCATE)`;
- expor `close()` em `globalDirectory` e chamá-lo no `gracefulShutdown`;
- considerar `PRAGMA optimize` periódico.

### 2.9 `restartRequired` (515) consome tentativas e pode pausar sessão sadia
`src/whatsapp.js:1187-1207`: qualquer `close` que não seja `loggedOut` entra no fluxo de reconexão com backoff e **incrementa** `reconnectAttempts`. O código `515 (restartRequired)` é **esperado** no handshake inicial (especialmente após re-emparelhamento) e não deveria contar como falha nem sofrer backoff longo. Hoje ele pode consumir as 8 tentativas e levar a sessão a `paused` indevidamente (risco já apontado em `docs/ai/REVISAO_AJUSTES_RECONEXAO.md`).

**Ação (P1):** tratar `statusCode === DisconnectReason.restartRequired` reconectando imediatamente, sem incrementar `reconnectAttempts` e sem backoff.

### 2.10 `Bad MAC` sem contador/observabilidade
O plano em `docs/ai/PLANO_FIX_RECONEXAO_WEBHOOK.md` previa um `badMacCount` por sessão; `grep` confirma que **não existe** `badMac` no código. O logger está em `error` (`whatsapp.js:33`), mas sem correlação por sessão nem agregação. Sem isso, é impossível saber se o `Bad MAC` persiste após o fix e se a sessão precisa de re-emparelhamento.

**Ação (P1):** envolver o processamento de `messages.upsert` em `try/catch`, incrementar `sessions[sessionId].badMacCount` quando a mensagem contiver `Bad MAC`, logar agregado (ex.: a cada 50) e expor no `getAllSessions`.

### 2.11 Vazamento de arquivos em `uploads/` quando a validação falha
`src/routes.js:404-483` (envio de mídia):
1. `resolveJid(sock, number)` roda **antes** de ler/remover o arquivo;
2. se `!number || (!file && !base64)` retorna `400` **antes** do `unlink`;
3. se `resolveJid` falha, retorna `422` **antes** do `unlink`.

Resultado: o arquivo do `multer` fica em `uploads/` para sempre. Evidência atual: **20 arquivos órfãos (~4,3 MB)** no diretório. O fluxo de status (`resolveMediaBufferFromRequest`, `:1571-1611`) usa `finally` e limpa corretamente — o fluxo de mensagens não.

**Ação (P1):** mover o cleanup para um `try/finally` que sempre remove `req.file?.path`, ou usar `multer.diskStorage` com GC periódico. Aplicar `limits` (§3.2).

### 2.12 `unhandledRejection` no fallback de botões (Evolution)
`src/evolutionRoutes.js:1328-1350`:
```js
if (activeMode === 'smart_fallback') {
    whatsapp.waitForDeliveryAck(instance, msg.key.id, activeTimeout).then(async (delivered) => {
        if (!delivered) {
            await sock.sendMessage(jid, { text: ... });   // pode lançar
            for (...) { await sock.sendMessage(...); }     // pode lançar
        }
    });
}
```
Não há `try/catch` no `.then`; uma falha de envio vira **rejeição não tratada** (e, sem handler global, pode derrubar o processo). O equivalente em `routes.js:705-726` tem `try/catch` — a camada Evolution não.

**Ação (P1):** adicionar `.catch(...)`/`try/catch` e um handler global de `unhandledRejection` (§4.1).

### 2.13 Timers e estruturas de entrega por mensagem
`src/whatsapp.js:84-85,125-192`: `deliveredMessageIds` usa um `setTimeout` por mensagem (2 min) e `pendingDeliveryAcks` um `setTimeout` por espera (12 s). Em alto volume (botões/Pix/2FA) isso gera milhares de timers. Funciona, mas é ineficiente.

**Ação (P2):** `Map` com TTL e um único timer de varredura periódica (ex.: a cada 30 s), ou LRU com expiração.

---

## 3. Segurança

### 3.1 CORS aberto + API key fail-open
- `src/server.js:20`: `app.use(cors())` libera `*` para todas as rotas, inclusive SSE.
- `src/apiKeyAuth.js:40`: sem `API_KEYS`/`API_KEY`, **tudo é público** (`return next()`).
- `.env.example` reforça “Vazio = API aberta (como hoje)”.

Em produção, um `.env` ausente/incompleto deixa a API escancarada para qualquer origem/rede: envio de mensagens, logout, criação de sessões e exclusão de dados.

**Ação (P0/P1):** `CORS_ORIGINS` via env; em `NODE_ENV=production`, **fail-closed** (recusar subir sem chave ou exigir chave); logar aviso ruidoso quando aberta.

### 3.2 Upload/body sem limites
- `src/routes.js:9`: `multer({ dest: 'uploads/' })` sem `limits.fileSize`/`files`/`fileFilter`.
- `src/server.js:21-22`: JSON/urlencoded de **100 MB**.
- `routes.js:428` e `:1590` decodificam `base64` inteiro em memória.
- `axios.get` de mídia sem `maxContentLength` (§2.3).

Risco de DoS por memória/disco e acúmulo em `uploads/` (já há 20 órfãos).

**Ação (P0):** `limits` no multer (ex.: 25 MB, 1 arquivo), baixar `express.json` para 5–10 MB, `fileFilter` por MIME, limite de download e GC de `uploads/` no boot + timer.

### 3.3 SSRF
Ver §2.3. **Ação (P0/P1):** allowlist/validação de host e bloqueio de IP privado/metadata.

### 3.4 SSE sem controle de clientes/validação
`src/routes.js:54-106`: `atendimentoSseClients` é um `Set` sem limite; cada conexão mantém um `setInterval` de heartbeat (25 s). O `emit` aceita qualquer payload e rebroadcasta. Sem API key (fail-open), é um canal pub/sub aberto.

**Ação (P2):** limitar clientes, validar tamanho/formato do payload, exigir token dedicado e expor métricas de conexões.

### 3.5 Sem rate limiting / headers de segurança
Não há `helmet`, `express-rate-limit` nem limite de tentativas de API key. Um atacante pode brute-force a chave e martelar endpoints caros (`onWhatsApp`, envio de mídia, `findContacts`).

**Ação (P1/P2):** `helmet`, rate limit por IP/chave nos endpoints sensíveis e limite de tentativas de autenticação.

### 3.6 Detalhes da API key
`src/apiKeyAuth.js:28-33` usa `timingSafeEqual` corretamente, mas retorna `false` cedo quando os tamanhos diferem (vaza o comprimento). Baixo risco. A chave é comparada em texto puro e vem de env (ok), mas não há rotação/escopo por sessão.

**Ação (P3):** comparar hashes de tamanho fixo e documentar rotação.

### 3.7 Privacidade em logs
- `src/whatsapp.js:822`: `[DEBUG-RECV]` loga `remoteJid`, `pushName` e **texto da conversa** em cada mensagem recebida.
- `src/routes.js:399`: em falha de envio, loga `body=${JSON.stringify(req.body)}` (inclui mensagem e número).
- `routes.js:766-812`: logs de presença expõem números.
- Webhook em modo `simple` envia o secret literal no header (default), sem HTTPS obrigatório.

**Ação (P1):** remover/`debug`-guardar `DEBUG-RECV`, mascarar telefones/textos, usar `pino` com níveis e `redact`, e considerar HMAC como default.

### 3.8 `/directory/sync-crm` sem limite
`src/routes.js:112-124`: aceita `records` ilimitado e roda tudo em uma transação. Um payload grande consome memória/CPU e infla o banco global.

**Ação (P2):** limitar o lote (ex.: 5.000 registros) e validar o formato de cada registro.

---

## 4. Confiabilidade / operação

### 4.1 Sem `uncaughtException`/`unhandledRejection`
`grep process.on` em `src/` encontra apenas `SIGINT`/`SIGTERM` (`whatsapp.js:1548-1549`). Há muitos `catch` fire-and-forget e promessas não aguardadas (§2.12); uma rejeição não tratada pode derrubar o processo sem log estruturado.

**Ação (P1):** handlers que logam via `pino`, incrementam métrica e fazem `gracefulShutdown` controlado (sem `process.exit` imediato).

### 4.2 `listen` sem tratamento e shutdown HTTP incompleto
`src/server.js:61` não tem callback de erro (`EADDRINUSE` mata silencioso). `gracefulShutdown` (`whatsapp.js:1521-1546`) chama `process.exit(0)` direto, sem:
- fechar o HTTP server (`server.close()`);
- aguardar requisições/SSE em andamento;
- fechar `globalDirectory.db` (§2.8);
- aplicar timeout de força (~10 s).

Não há handler 404 nem error handler global `(err, req, res, next)` no Express.

**Ação (P1):** guardar a referência do `server`, tratar erro do `listen`, fechar conexões no SIGTERM com timeout e adicionar error handler/404 padronizados.

### 4.3 Auto-conexão de todas as sessões no boot
`src/server.js:48-55` itera `savedSessionIds` e chama `connectToWhatsApp` **sem limite de paralelismo**. Com 7 sessões está ok; com dezenas satura memória/quota e pode disparar reconexões em cascata/banimentos.

**Ação (P1):** fila com concorrência 2–3 e atraso entre conexões.

### 4.4 Webhooks sem fila e sem formato Evolution
`sendWebhook` (`whatsapp.js:337-366`) faz `axios.post` inline com timeout de 10 s e retry `[1500,3000]ms`, sem jitter, sem fila e sem DLQ. É chamado sem `await` em vários handlers (`messages.upsert`, `messages.update`, etc.), então rajadas criam conexões HTTP concorrentes ilimitadas. Além disso, o payload é `{ sessionId, event, data }` com eventos internos (`messages.upsert`), enquanto clientes Evolution esperam `{ event, instance, data, destination, ... }` com nomes como `MESSAGES_UPSERT`/`CONNECTION_UPDATE` — possível incompatibilidade silenciosa.

**Ação (P1/P2):** fila com concorrência limitada + jitter + DLQ em SQLite; mapear nomes de eventos para o padrão Evolution e documentar o contrato.

### 4.5 Escrita síncrona de estado + concorrência sem lock
`saveWebhooks`/`setOnlineStatus`/`setButtonSettings`/`savePersistedLabels` usam `fs.writeFileSync` (`whatsapp.js:200,261,293,377`). Leitura-modificação-escrita não é atômica; `setWebhook` concorrentes = **last-writer-wins**. O processo é single-instance (`ecosystem.config.js:6`), então o risco é entre operações assíncronas.

**Ação (P1):** escrita atômica (temp + `rename`) e serialização por mutex/fila; ou migrar para SQLite.

### 4.6 `better-sqlite3` síncrono no caminho quente
`sqliteAuthState.js`: prepared statements síncronos para cada `keys.get/set`; `saveStoreSnapshot` serializa chats/contatos/200×50 mensagens e roda no loop principal. O debounce de 30 s existe, mas o flush é pesado e, em picos de `messages.upsert`, bloqueia o event loop do Baileys (que também cuida do websocket).

**Ação (P2):** medir com `perf_hooks`; se for gargalo, mover snapshot para worker thread ou reduzir estrutura (§7.2).

### 4.7 Timers de entrega
Ver §2.13.

### 4.8 Banco global nunca fechado
Ver §2.8.

### 4.9 `installStatusStanzaAck` pode não instalar o workaround
`whatsapp.js:119-133`: se `sock.ws` ainda não existir no momento da chamada (`:120`), a função retorna silenciosamente e **não tenta novamente**. O workaround do `<status>` (issue #2858) é importante para não perder mensagens/derrubar a sessão ~50 min após conectar.

**Ação (P2):** tentar instalar após o evento `open`/`CB:status` ou reagendar com timeout curto, logando quando não conseguir.

### 4.10 Guarda anti-socket-obsoleto com janela de corrida
`whatsapp.js:1160-1161`:
```js
const currentSession = sessions[sessionId];
if (!currentSession || (currentSession.sock && currentSession.sock !== sock)) return;
```
Entre `sessions[sessionId] = { ... sock: null ... }` (`:1088`) e `sessions[sessionId].sock = sock` (`:1152`), `currentSession.sock` é `null`; nesse intervalo, um evento do socket **antigo** passa pela guarda e pode mutar o estado da sessão nova. A janela é curta, mas existe (há `await`s no meio: `useSQLiteAuthState`, `getCachedBaileysVersion`).

**Ação (P2):** guardar um `generation`/token por sessão e comparar, ou remover listeners do socket antigo de forma síncrona antes de criar o novo.

---

## 5. Performance / escalabilidade

### 5.1 N+1 em `/contacts` e `/chat/findContacts`
`src/routes.js:1043-1156` e `src/evolutionRoutes.js:731-940` iteram **todos** os contatos/chats e, para cada item, chamam:
- `globalDirectory.resolveIdentity(jid)` → 1–2 queries SQLite síncronas;
- `whatsapp.findGlobalPushName(jid)` → varre **todas as sessões e todas as mensagens** (`whatsapp.js:1588-1656`).

Com milhares de contatos, isso vira **O(n) queries + O(n×m) varredura de mensagens** por requisição, bloqueando o event loop.

**Ação (P1):** resolver identidades em lote (uma query `WHERE phone_e164 IN (...)`), montar um cache `jid → identity` por requisição e evitar `findGlobalPushName` no caminho de listagem (usar apenas dados já indexados). Idealmente paginar.

### 5.2 `searchIdentities` com `LIKE '%termo%'` e N+1
`globalDirectory.js:105-115` faz varredura completa em 6 colunas (sem índice) e `:418-430` resolve cada resultado individualmente. Em volume, custo alto.

**Ação (P2):** SQLite **FTS5** (`identities_fts`) para nome e índice para `phone_e164`; retornar as colunas já na query de busca (sem N+1).

### 5.3 `getIdentityByLast8Prefix` heurístico e suposições de tipo
- `globalDirectory.js:59-71` casa `last8` + `substr(phone,1,4)` (DDD) e escolhe “mais longo/mais recente”. Fonte provável de falsos positivos/negativos em números internacionais e na regra brasileira do 9º dígito. Priorizar `lid_pn_map` como fonte primária e documentar limitações.
- Várias rotas assumem `number` string e chamam `number.includes(...)` (`routes.js:765,896,911`). Se o cliente enviar JSON numérico, dá `TypeError` → 500. **Ação:** normalizar com `String(number)` e validar com schema.

### 5.4 `findGlobalPushName` O(n²)
`whatsapp.js:1588-1656` varre todas as sessões e todas as mensagens de cada sessão para resolver um único nome. Chamado em loops de contatos (§5.1). **Ação:** índice em memória `jid → pushName` atualizado nos eventos, ou consultar apenas o diretório global.

### 5.5 `statusReceipts` sem poda e `labelAssocs` volátil
`whatsapp.js:749-751`: `statusReceipts` e `labelAssocs` vivem só em memória. `pruneStatuses` (`:638-645`) poda `statuses`, mas **não** `statusReceipts`; com muitos status visualizados, o objeto cresce indefinidamente. `labelAssocs` não entra no snapshot (`sqliteAuthState.js:158-192`), então as associações de labels se perdem no restart.

**Ação (P2):** podar `statusReceipts` junto de `pruneStatuses` (mesmo TTL) e persistir `labelAssocs` (ou reconstruir via API).

### 5.6 `resolveJid`/`onWhatsApp` em todo envio
`routes.js:16-30` e `evolutionRoutes.js:31-45` chamam `sock.onWhatsApp` a cada mensagem. É uma ida à rede por envio; poderia usar cache curto por número. Baixo impacto individual, mas relevante em alto volume.

### 5.7 Índices e consultas
`identities` tem índice em `phone_last8` e `lid`, mas não em `updated_at` (usado em `ORDER BY`) e a busca textual não usa índice. `lid_pn_map` tem índice em `phone_e164`; ok. **Ação:** revisar `EXPLAIN QUERY PLAN` das consultas quentes.

---

## 6. Qualidade de código / manutenibilidade

### 6.1 Arquivos monolíticos
`whatsapp.js` (2.217), `routes.js` (1.848), `evolutionRoutes.js` (1.446). **Sugestão de divisão:**
- `whatsapp/session.js` (conexão/reconexão), `whatsapp/webhooks.js` (fila/envio/assinatura), `whatsapp/store.js` (chats/contatos/mensagens), `whatsapp/messages.js` (envio/reação/download), `whatsapp/statuses.js`, `whatsapp/directory-bridge.js`;
- `routes/` por recurso (sessions, messages, groups, labels, status, directory);
- `services/` compartilhado entre as duas camadas.

### 6.2 Duplicação entre `routes.js` e `evolutionRoutes.js`
Resolução de JID, envio de mídia, typing/presence, status, botões e busca de contatos são reimplementados com nomes diferentes. Extrair **service layer** (`services/messages.js`, `services/groups.js`, `services/contacts.js`) consumido pelas duas camadas. Isso também elimina divergências (ex.: o fallback de botões tem `try/catch` em uma camada e não na outra — §2.12).

### 6.3 Validação de entrada inconsistente
`req.body`/`req.query` lidos direto; `number.replace(/[^0-9]/g, '')` repetido; sem schema; suposições de tipo (§5.3). **Ação:** `zod`/`joi` em middleware por rota, padronizar `400` e validar `sessionId` (§2.1).

### 6.4 Tratamento de erro e logging
- `routes.js`: **56** ocorrências de `res.status(500).json` e 82 `catch`; há mistura de 500/400/`throw` e mensagens genéricas.
- `evolutionRoutes.js`: 36 ocorrências de 500.
- **Não há** error handler global em `server.js` nem 404.
- `console.log` com PII (`[DEBUG-RECV]`) e `console.error` com body inteiro (§3.7). `pino` (`waLogger`) existe, mas só para o Baileys.

**Ação (P1):** `asyncHandler` + middleware único `(err, req, res, next)` com `requestId`, log estruturado e formato de erro consistente; logger único com níveis e redaction.

### 6.5 Constantes/magic numbers
`whatsapp.js` tem boas constantes no topo, mas timeouts/retries aparecem hardcoded (`10000` webhook, `12000` ack, `30000` keepalive/connect, `25000` SSE heartbeat, `100mb`, `15000` delay de digitação). **Ação:** centralizar em `config.js` lendo do `.env`.

### 6.6 Sem TypeScript / tipagem
CommonJS puro. Avaliar `// @ts-check` + JSDoc nos pontos de fronteira (sessão, mensagens, diretório) — reduz bugs de `undefined` em objetos Baileys (ex.: `store.messages[jid]` pode ser `undefined`, `whatsapp.js:1145`, `routes.js:305`).

### 6.7 Dependências e lockfile
- `@whiskeysockets/baileys: ^7.0.0-rc14` (`package.json:22`) é **release candidate** com range `^`; um `npm install` pode puxar rc15+ com breaking changes. O código tem workaround para bug conhecido (`whatsapp.js:104-133`, issue #2858). **Fixar versão exata** e ter teste de fumaça de conexão.
- `cors: ^2.8.6` está ok hoje (2.8.6 existe), mas fixar exato é recomendável.
- Não há `.nvmrc` nem `engines`; o Node usado é v20.20.2. **Ação:** adicionar ambos.

### 6.8 Geração de documentação acoplada
`generate_docs.js` (1.718 linhas) gera `public/docs.html` (4.546) e `public/index.html` (2.141); há ainda `API.md` (1.078 linhas) e `README.md` (366). Documentação duplicada diverge facilmente. **Ação:** fonte única (OpenAPI/JSON) gerando os três, com geração no CI em vez de commitar HTML.

---

## 7. Dados / modelagem

### 7.1 Múltiplos SQLite por sessão + banco global
Design razoável, mas `global_directory.db` é singleton aberto no import; escalar horizontalmente (cluster) gera contenção de escrita no WAL compartilhado. PM2 `instances: 1` (`ecosystem.config.js:6`) mitiga, mas é só convenção — **documentar que não se deve rodar em cluster com SQLite compartilhado**.

### 7.2 Mensagens como JSON em `session_store`
`sqliteAuthState.js:175-192`: `buildTrimmedMessagesSnapshot` serializa até 200 chats × 50 mensagens inteiro como JSON e reescreve tudo a cada flush (não incremental). Para chats ativos, reprocessa centenas de KB. **Sugestão:** tabela `messages(key_id PK, chat_jid, ts, json)` com inserção incremental (`ON CONFLICT`) e índice `(chat_jid, ts)`; ou aceitar que o store seja apenas cache.

### 7.3 Retenção e limpeza
- `global_directory` não tem política de retenção; cresce com upserts por mensagem.
- `store.statuses` tem TTL (24 h) e limite (300), mas não é persistido.
- `statusReceipts` sem poda (§5.5).
- `deliveredMessageIds` limpa por timer (§2.13).
- `uploads/` sem GC (§2.11).
- `.bak` e backups pesados no diretório: `src/whatsapp.js.bak-pushname` (36 KB) e `auth_info_baileys_*.db{,-wal,-shm}.bak-*` (~10 MB). `.gitignore` cobre `*.bak*`, mas ocupam espaço e podem ir para a imagem Docker. **Ação:** mover para storage externo rotacionado.

### 7.4 Consistência do diretório
`recordLidMapping` usa `findExistingIdentityRow`, que faz matching fuzzy por `last8`+DDD (§5.3). Isso pode **vincular LID ao telefone errado**. Priorizar `lid_pn_map` exato e só usar fuzzy quando não houver exato, registrando o caso para auditoria.

---

## 8. Documentação e DX

- Consolidar docs (§6.8) e commitar só a fonte, gerando HTML no CI.
- Adicionar `.nvmrc` e `engines` no `package.json` (Node 20).
- Adicionar `eslint`/`prettier` (consistência entre ~6.3k linhas) e `AGENTS.md`/`CONTRIBUTING.md` com comandos de lint/test/dev.
- Não há CI (GitHub Actions) para lint + testes + build Docker.
- `install.sh:34` usa `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -` (pipe-to-shell) e `npm install` (não `ci`). Em produção, fixar versão/checksum e usar `npm ci`. Além disso, `build-essential` só é instalado dentro do `if` que checa `curl/git/ffmpeg`; se esses já existirem mas `build-essential` não, a compilação nativa de `better-sqlite3` pode falhar. **Ação:** checar/instalar `build-essential` explicitamente.
- `.env.example` documenta bem as variáveis, mas não há validação de env no boot (ex.: `WEBHOOK_SECRET_MODE` inválido cai em `simple` silenciosamente).

---

## 9. Priorização sugerida (ordem de execução)

| # | Severidade | Item | Esforço |
|---|---|---|---|
| P0 | 🔴 Alta | §2.1 Validar `sessionId`/`instance` (path traversal + `rmSync` recursivo) | Baixo |
| P0 | 🔴 Alta | §2.2 Não vazar secret do webhook em `GET /sessions` | Baixo |
| P0 | 🔴 Alta | §2.3/§3.3 Bloquear SSRF (webhook + mídia) | Médio |
| P0 | 🔴 Alta | §2.4 Mount único de `evolutionRoutes` com auth consistente | Baixo |
| P0 | 🔴 Alta | §3.2/§2.11 Limites de upload/body + GC de `uploads/` | Baixo |
| P0 | 🔴 Alta | §3.1 CORS por origem + API key fail-closed em produção | Baixo |
| P1 | 🟠 Média | §2.8/§4.8 Checkpoint WAL periódico + fechar `globalDirectory` no shutdown | Baixo |
| P1 | 🟠 Média | §2.9 Tratar `restartRequired` (515) sem consumir tentativas | Baixo |
| P1 | 🟠 Média | §4.1/§4.2 `uncaughtException`/`unhandledRejection` + shutdown HTTP completo + error handler/404 | Baixo |
| P1 | 🟠 Média | §2.5/§2.6 Estado `paused`/`disconnected` correto + retomada via `/instance/connect` | Médio |
| P1 | 🟠 Média | §2.10/§2.12 `badMacCount` + corrigir rejeição no fallback Evolution | Baixo |
| P1 | 🟠 Média | §3.7 Remover `DEBUG-RECV`/PII + logger único | Médio |
| P1 | 🟠 Média | §4.4/§4.5 Fila de webhooks + escrita atômica de JSON | Médio |
| P1 | 🟠 Média | §5.1/§5.4 N+1/O(n²) em contatos e `findGlobalPushName` | Médio |
| P1 | 🟠 Média | §2.13/§5.5 Timers e `statusReceipts` sem poda | Baixo |
| P1 | 🟠 Média | §2.7 Limpeza completa em `resetSession` (labels/webhook/settings) | Baixo |
| P2 | 🟡 Baixa | §7.2 Mensagens incrementais + FTS5 (§5.2) | Alto |
| P2 | 🟡 Baixa | §6.1/§6.2 Refatorar monólitos + service layer | Alto |
| P2 | 🟡 Baixa | §6.3 Validação de entrada (zod/joi) | Médio |
| P2 | 🟡 Baixa | §6.4 Centralizar erros/logging | Médio |
| P2 | 🟡 Baixa | §3.4/§3.5 SSE limitado + rate limiting/helmet | Médio |
| P2 | 🟡 Baixa | §3.8 Limite no `sync-crm` | Baixo |
| P2 | 🟡 Baixa | §4.9/§4.10 Robustez do workaround e da guarda de socket | Baixo |
| P2 | 🟡 Baixa | §6.8 Documentação de fonte única | Médio |
| P2 | 🟡 Baixa | Testes + lint + CI (§8) | Médio |
| P3 | 🟢 Mínima | §6.7 Fixar Baileys/`cors` exatos + `.nvmrc`/`engines` | Baixo |
| P3 | 🟢 Mínima | §7.3 Limpar `.bak`/backups; §8 endurecer `install.sh` | Baixo |
| P3 | 🟢 Mínima | §6.6 `// @ts-check`/JSDoc nas fronteiras | Baixo |
| P3 | 🟢 Mínima | §5.6 Cache de `onWhatsApp`; §5.7 índices | Baixo |
| P3 | 🟢 Mínima | §4.4 Payload de webhook no formato Evolution | Médio |

---

## 10. Resumo executivo

O projeto é **funcional e relativamente bem estruturado** para o que se propõe: WAL, debounce de store, reconexão com backoff+jitter, cache de versão do WA, diretório LID/phone e compatibilidade Evolution. A revisão anterior (Claude) acertou a maior parte dos achados; esta revisão **confirma os itens válidos, corrige detalhes desatualizados e adiciona riscos concretos** encontrados agora.

**Corrigir já (P0):**
1. **Path traversal** por `sessionId`/`instance`, que em `deleteSQLiteSession` chega a `rmSync` recursivo de diretório arbitrário.
2. **Vazamento do secret do webhook** em `GET /api/sessions` (`webhookUrl` devolve o objeto cru).
3. **SSRF** via webhook e via URL de mídia/status (inclui acesso a metadata de cloud e rede interna).
4. **Mount duplicado/inconsistente** da camada Evolution (auth dependente de ordem + dupla verificação).
5. **Limites de upload/body** e **GC de `uploads/`** (já há 20 arquivos órfãos/4,3 MB).
6. **CORS aberto + API key fail-open** em produção.

**Confiabilidade (P1):**
- WAL do banco global em ~57 MB sem checkpoint periódico e **sem fechar o banco no shutdown**;
- `restartRequired` (515) consumindo tentativas e pausando sessões sadias;
- ausência de `uncaughtException`/`unhandledRejection`, `listen` sem tratamento e shutdown HTTP incompleto;
- estado `paused`/`disconnected` inconsistente e sem retomada automática;
- `Bad MAC` sem contador/observabilidade;
- webhooks síncronos/concorrência ilimitada e sem formato Evolution;
- `resetSession` deixando labels/webhook/settings órfãos;
- N+1/O(n²) em listagens de contatos e `findGlobalPushName`.

**Manutenibilidade (P2):** ~6.3k linhas em 3 monólitos, lógica duplicada entre as duas camadas, 56 `500` repetidos sem error handler global, `console.log` com PII, sem validação de schema e sem testes/CI. O maior ganho de longo prazo é **modularizar**, criar um **service layer compartilhado** e introduzir **validação + observabilidade padronizadas**.

**Dados/privacidade:** credenciais e conteúdo de conversa em log; secret de webhook em claro por padrão (`simple`) e potencialmente exposto em `/sessions`; mensagens reescritas integralmente a cada flush; `global_directory.db` com PII copiado para a imagem Docker por falta de `*.db*` no `.dockerignore`.

Tudo acima foi localizado no código atual; nenhum arquivo de código foi alterado nesta revisão.
