# Revisão do Projeto `baileys-api` — Melhorias Recomendadas

> Revisão estática do código em `src/`, configuração (Docker/PM2/env) e arquivos de dados.
> Nenhuma alteração de código foi feita; este documento apenas aponta melhorias.

## Visão geral

Arquitetura atual: API REST em Node.js (CommonJS) sobre Baileys, com:

- `src/server.js` — bootstrap do Express, monta rotas e auto-conecta sessões.
- `src/routes.js` (~1848 linhas) — API própria.
- `src/evolutionRoutes.js` (~1446 linhas) — camada de compatibilidade Evolution API v2.
- `src/whatsapp.js` (~2179 linhas) — núcleo Baileys, sessões, webhooks, reconexão.
- `src/sqliteAuthState.js` — persistência de auth/store em SQLite (WAL).
- `src/globalDirectory.js` — diretório global de identidades (phone/LID/CRM) em SQLite.
- `src/apiKeyAuth.js` — autenticação opcional por API key.

Os 3 arquivos principais (`routes`, `evolutionRoutes`, `whatsapp`) somam ~5.500 linhas — principal alvo de refatoração.

---

## 1. Correções de bug / riscos altos

### 1.1 Rotas da Evolution API montadas de forma duplicada e inconsistente
Em `src/server.js:44-45`:

```js
app.use(requireApiKey, evolutionRoutes);
app.use('/api', evolutionRoutes);
```

- As mesmas rotas são registradas **duas vezes** (raiz e `/api`). Isso duplica a tabela de rotas, dificulta documentação e pode gerar comportamento ambíguo.
- A primeira montagem aplica `requireApiKey` **sem prefixo**, capturando praticamente *todas* as requisições não tratadas antes — inclusive `GET /` que poderia colidir com o `express.static`.
- **Sugestão:** escolher um único prefixo (ex.: `/api/v2` ou raiz) e montar só uma vez. Se quiser compatibilidade, usar montagem explícita com prefixo.

### 1.2 `requireConnection` faz trabalho redundante e pode lançar
`src/routes.js:33-48`: chama `whatsapp.getSocket(sessionId)` só para descartar o resultado — o `sock` não é usado. Além disso, `getStatus` já é verificado em seguida. Remover a chamada a `getSocket` ou usá-la de fato.

### 1.3 Webhooks sem controle de concorrência nem fila
`sendWebhook` em `src/whatsapp.js:306-335`:

- Dispara `axios.post` **dentro do handler de eventos do Baileys** (`messages.upsert`, etc.). Bloquear/atrasar o event loop afeta a saúde da conexão.
- Retry inline com `setTimeout` mantém a promise viva até 10s + retries por evento; sob rajada de mensagens isso gera muitas conexões HTTP simultâneas.
- **Sugestões:** mover envio para uma fila assíncrona (in-memory ou BullMQ), com concorrência limitada, e não `await` no handler de eventos.

### 1.4 `deliveredMessageIds` e `pendingDeliveryAcks` crescem sem limite claro
`src/whatsapp.js:84-85,125-136`: `setTimeout` de limpeza por mensagem funciona, mas para sessões com alto volume há muitos timers. Considerar `Map` com TTL único ou cleanup periódico.

### 1.5 Injeção de `sessionId` nas rotas valida pouco
Vários endpoints usam `req.params.sessionId` diretamente para montar caminhos de arquivo (ver `sqliteAuthState.js:15` — `path.join(baseDir, PREFIX + sessionId)`). Um `sessionId` com `../` pode escapar do diretório base (path traversal) ao criar/ler/deletar DBs.
- **Sugestão:** validar `sessionId` com regex (`/^[A-Za-z0-9_-]+$/`) em middleware único.

### 1.6 Upload `multer` sem limites
`src/routes.js:9`: `multer({ dest: 'uploads/' })` sem `limits.fileSize`/`fileFilter`. Combinado com `express.json({ limit: '100mb' })` e `urlencoded 100mb` em `server.js:21-22`, há risco de DoS por payload/arquivo grande.
- **Sugestão:** reduzir limite do JSON ao necessário; definir `fileSize` no multer; limpar arquivos em `uploads/` após envio (hoje eles se acumulam — veja `uploads/` no diretório).

### 1.7 Escrita síncrona de arquivos de estado
`saveWebhooks`, `setOnlineStatus`, `savePersistedLabels` usam `writeFileSync` (ex.: `whatsapp.js:169,230,346`). Escritas síncronas frequentes bloqueiam o event loop.
- **Sugestão:** `fs.promises.writeFile` com debounce, ou migrar para SQLite (já usado no projeto).

### 1.8 Concorrência de escrita em arquivos JSON sem lock
Leitura-modificação-escrita de `webhooks.json`/`session_settings.json` não é atômica; com múltiplas requisições simultâneas pode haver perda de dados.
- **Sugestão:** escrita atômica (arquivo temporário + `rename`) e/ou serialização por mutex.

---

## 2. Segurança

### 2.1 CORS totalmente aberto
`src/server.js:20`: `app.use(cors())` libera qualquer origem. Para uma API que envia mensagens e controla sessões, restringir via `CORS_ORIGINS`.
- **Risco relacionado:** se `API_KEYS` estiver vazio, **a API roda aberta** (`apiKeyAuth.js:40`). Em produção isso significa qualquer um na rede controla as sessões. Adicionar aviso ruidoso no boot ou exigir chave em `NODE_ENV=production`.

### 2.2 Comparação de secret do webhook
`buildWebhookHeaders`/`getWebhookSecret`: no modo `simple` o secret trafega como header literal. Garantir HTTPS e considerar modo HMAC como default.

### 2.3 `.env` presente no diretório (fora do git)
Há `.env` real no diretório (ignorado pelo git, ok), mas os bancos `auth_info_baileys_*`, `global_directory.db*` e `baileys_store.json` estão no working dir com **grande volume de dados sensíveis** e WALs enormes (ex.: `global_directory.db-wal` ~59 MB). Garantir que backups/`docker cp` não vazem credenciais; idealmente mover dados para volume dedicado (ex.: `./data/`).

### 2.4 Endpoint SSE `/atendimento-events/emit` é público na prática
Ele broadcasta eventos para todos os clientes SSE, sem validação de origem/autenticação além do API key global. Validar payload e talvez exigir chave mesmo quando `API_KEYS` vazio.

---

## 3. Confiabilidade / operação

### 3.1 Auto-conexão de todas as sessões no boot
`src/server.js:48-55`: conecta **todas** as sessões em paralelo sem limite. Com muitas instâncias isso satura CPU/memória e pode disparar banimentos. Considerar limite de concorrência e atraso entre conexões.

### 3.2 WAL não é checkpointado regularmente
Vários WALs estão grandes (`*-wal` de vários MB). Embora `closeDb` faça `wal_checkpoint(TRUNCATE)`, sessões longas nunca fecham. Agendar `wal_checkpoint` periódico (ex.: a cada N minutos) para evitar crescimento indefinido.

### 3.3 Docker com bind-mount do projeto inteiro
`docker-compose.yml:15`: `./:/app` sobrepõe o código buildado e expõe todos os `.db` no container. Para produção, usar somente volume de dados (`./data:/app/data`) e não montar o código.

### 3.4 `Dockerfile` usa `npm install` e não fixa usuário
- `npm install --omit=dev` é aceitável, mas para reprodução use `npm ci` (com `package-lock.json`) e cache de camadas correto.
- Roda como `root`. Criar usuário não-root e `USER node`.
- Não há `HEALTHCHECK`.

### 3.5 `npm test` não existe
`package.json`: `"test": "echo \"Error: no test specified\" && exit 1"`. Não há testes automatizados nem lint. Adicionar ao menos testes de unidade para `globalDirectory` (normalização/resolução LID) e `apiKeyAuth`.

### 3.6 Arquivos `.bak` e backups de DB versionados/no diretório
`src/whatsapp.js.bak-pushname`, `*.db.bak-*`, `*-shm.bak-*`, `*-wal.bak-*` poluem o diretório. O `.gitignore` cobre `*.bak*`, mas os arquivos de dados são grandes — limpar e manter fora do working dir.

### 3.7 Falta de shutdown gracioso
`server.js` não trata `SIGTERM`/`SIGINT`: sessões e SQLite não são fechados de forma limpa (risco de WAL corrompido / perda de store).
- **Sugestão:** capturar sinais, parar de aceitar conexões, `sock.end()`, `closeDb()`, `db.close()` e `process.exit(0)`.

---

## 4. Qualidade de código / manutenibilidade

### 4.1 Arquivos monolíticos
- `whatsapp.js` (2179 linhas), `routes.js` (1848), `evolutionRoutes.js` (1446).
- **Sugestão:** separar por domínio:
  - `whatsapp/session.js` (conexão/reconexão)
  - `whatsapp/webhooks.js` (fila/envio/sign)
  - `whatsapp/store.js` (chats/contatos/mensagens)
  - `whatsapp/messages.js` (envio/reação/download)
  - `routes/` dividido por recurso (sessions, messages, groups, labels, status...).

### 4.2 Duplicação entre `routes.js` e `evolutionRoutes.js`
Muita lógica de envio/consulta é reimplementada com nomes diferentes. Extrair um **service layer** compartilhado (ex.: `services/messages.js`, `services/groups.js`) consumido pelas duas camadas.

### 4.3 Falta de validação de entrada consistente
Corpos de requisição são lidos direto de `req.body`/`req.query` (ver `directory/sync-crm`, `messages/text`, etc.). Não há schema validation.
- **Sugestão:** introduzir `zod` ou `joi` e validar em middleware; padronizar respostas de erro.

### 4.4 Tratamento de erro repetitivo e inconsistente
Mistura de `res.status(500).json({ success:false, error })`, `res.status(400).json({ error })` e `throw`. Centralizar com `next(err)` + error handler único que loga e formata (incluindo `requestId`).

### 4.5 Logging inconsistente (console + pino)
Há `console.log/error/warn` espalhados, mas `pino` já é dependência. Padronizar em um logger único com níveis, correlação por `sessionId`/`requestId` e remover `console.*`.

### 4.6 Magic numbers e constantes espalhadas
`whatsapp.js` tem várias constantes no topo (bom), mas retries/timeouts aparecem hardcoded em outros pontos (`120000`, `10000`, `100mb`, `12000`). Centralizar em `config.js` lendo do `.env`.

### 4.7 Nenhum TypeScript / tipagem
Projeto CommonJS puro, sem tipagem. Avaliar migração incremental para TypeScript ou uso de JSDoc + `// @ts-check` para pegar bugs (especialmente nos formatos de mensagem do Baileys).

### 4.8 Versões de dependências "flutuantes"/RC
`@whiskeysockets/baileys: ^7.0.0-rc14` é release candidate. Pin exato e documentar processo de upgrade, já que mudanças de protocolo podem quebrar produção.

---

## 5. Dados / modelagem

### 5.1 Múltiplos bancos SQLite por sessão + banco global
Design razoável, mas:
- `globalDirectory.db` é um singleton aberto no import; se o processo escalar horizontalmente (múltiplas instâncias), há contenção de escrita no mesmo arquivo WAL.
- PM2 `instances: 1` (`ecosystem.config.js`) evita o problema, mas está apenas como convenção — documentar que **não** deve rodar em cluster com SQLite compartilhado.

### 5.2 `searchIdentities` faz resolução N+1
`globalDirectory.js:418-430`: para cada resultado chama `resolveIdentity` (novas queries). Para `limit` alto, é ineficiente. Retornar colunas já na query de busca.

### 5.3 Trim/snapshot de mensagens em JSON dentro do SQLite
`buildTrimmedMessagesSnapshot` serializa objetos grandes em `session_store`; cada save reescreve tudo. Considerar tabela de mensagens normalizada ou aceitar que store seja apenas cache.

---

## 6. Documentação e DX

- `README.md` extenso (bom), mas há muitos arquivos de docs soltos (`docs/ai/*.md`, `public/docs.html` gerado por `generate_docs.js` de 73 KB). Consolidar e versionar geração de docs (script → CI) em vez de commitar HTML gerado.
- Adicionar `AGENTS.md`/`CONTRIBUTING.md` com comandos de lint/test/dev.
- Adicionar `.nvmrc`/campo `engines` no `package.json` (Node 20).

---

## 7. Priorização sugerida

| Prioridade | Item | Impacto |
|-----------|------|---------|
| P0 | Corrigir montagem duplicada de `evolutionRoutes` (1.1) | Rotas ambíguas/exposição |
| P0 | Validar `sessionId` (path traversal) (1.5) | Segurança |
| P0 | Exigir/acusar API key em produção + CORS restrito (2.1) | Segurança |
| P1 | Fila de webhooks fora do event loop (1.3) | Estabilidade |
| P1 | Limites de upload/payload (1.6) | DoS |
| P1 | Shutdown gracioso + checkpoint WAL periódico (3.2/3.7) | Integridade dados |
| P1 | Escrita atômica de JSON de estado (1.7/1.8) | Integridade dados |
| P2 | Refatorar monolitos em módulos (4.1/4.2) | Manutenibilidade |
| P2 | Validação de entrada + error handler central (4.3/4.4) | Robustez |
| P2 | Logger unificado + config central (4.5/4.6) | Observabilidade |
| P3 | Testes automatizados + lint (3.5) | Qualidade |
| P3 | Docker non-root + `npm ci` + healthcheck (3.4) | Operação |
| P3 | TS/JSDoc check + pin Baileys (4.7/4.8) | Qualidade |

---

## Resumo executivo

O projeto é funcional e já tem boas práticas (WAL, debounce de store, reconexão com backoff+jitter, diretório de identidades LID/phone, camada Evolution). Os riscos mais urgentes são de **segurança/estabilidade**: montagem duplicada de rotas, falta de validação de `sessionId` (path traversal), CORS/API key abertos por padrão, uploads sem limite e envio de webhooks síncrono no event loop. Em seguida, o ganho maior vem de **modularizar** os três arquivos gigantes e criar um **service layer compartilhado** entre as duas camadas de rotas, além de testes e shutdown gracioso.
