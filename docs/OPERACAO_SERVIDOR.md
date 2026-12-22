# Runbook Operacional do Servidor — baileys-api

> Documento **sanitizado**. Não contém valores reais de `.env`, API keys, secrets,
> URLs privadas de webhook, telefones, JIDs, nomes de clientes nem conteúdo de bancos.
> Sempre atualizar junto com `docs/ai/SYSTEM_MAP.md` e `README.md`.

Este runbook descreve como operar, atualizar, diagnosticar e fazer backup do serviço
`baileys-api` em produção (estado pós P00, P0, P1 e P2 — linha `main`).

---

## 1. Inventário técnico (agregado / mascarado)

| Item | Valor observado (metadado) |
|---|---|
| Sistema operacional | Ubuntu 24.04 LTS (kernel 6.8.x, x86_64) |
| Runtime | Node `v20.x` LTS (engine do `package.json`: `>=20 <21`) |
| Gerenciador de processo | PM2 `7.x` (processo único `baileys-api`, `mode: fork`) |
| Instância PM2 | `instances: 1`, `autorestart: true`, `watch: false`, `max_memory_restart: '1G'`, `kill_timeout: 15000` |
| Ambiente PM2 injetado | `NODE_ENV=production`, `PORT=3000` |
| RAM do processo (amostra) | ~150 MB RSS |
| Disco raiz | ~193 GB totais, ~130 GB livres (~33% usado) |
| Sessões persistidas | algumas unidades de `auth_info_baileys_*.db` (contagem exata omitida) |
| Porta HTTP | `3000` (padrão; sobrescrevível por `PORT`) |
| Readiness | `GET /ready` (P3-2C): verifica shutdown, acesso ao `UPLOADS_DIR` e saúde do SQLite; `200`/`503` (ver §4) |
| Artefatos `*.bak-*` no disco | `.env.bak-*`, `webhooks.json.bak-*`, `auth_info_*.db*.bak-*`, `src/whatsapp.js.bak-pushname` — **ignorados** por `.gitignore`/`.dockerignore`, mas contêm segredos/dados: manter fora de backups e remover após conferir |

> ⚠️ Os valores acima são **agregados**. Nunca cole em tickets/logs o conteúdo de
> `webhooks.json`, `session_settings.json`, `labels_*.json` ou trechos de `.db`.

### 1.1 Pacote `ecosystem.config.js`

```js
module.exports = {
  apps: [
    {
      name: 'baileys-api',
      script: 'src/server.js',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      // Folga para o shutdown gracioso (~10s) sem SIGKILL prematuro.
      kill_timeout: 15000,
      env: { NODE_ENV: 'production', PORT: 3000 }
    }
  ]
};
```

Pontos de atenção:

- **`instances: 1` é obrigatório.** O estado das sessões (sockets Baileys, caches,
  tokens SSE, fila de webhooks) é **em memória**. Rodar em cluster (`instances > 1`)
  duplica sockets/mensagens e corrompe a consistência. Não habilitar `pm2 reload`
  multi-instância; `reload` com uma instância reinicia o processo.
- **`kill_timeout: 15000`** dá folga ao shutdown gracioso (timeout interno de ~10s em
  `src/http/shutdown.js`). Não reduzir abaixo de ~12000 ms.
- **`max_memory_restart: '1G'`** protege a VPS (1–2 GB). Os caches têm teto (P1-3/P2-2)
  para não crescerem sem controle; um restart por memória indica vazamento a investigar.

### 1.2 Arquivos persistidos em disco

Todos ficam no **diretório raiz do projeto** (`BASE_DIR`), exceto uploads (configurável).

| Arquivo | Origem | Conteúdo (categoria) | `resetSession` (loggedOut/401) | `deleteSession` (exclusão) | Backup? |
|---|---|---|---|---|---|
| `global_directory.db` (+ `-wal`/`-shm`) | `src/globalDirectory.js` | Diretório global de contatos (SQLite WAL) | **Preserva** | **Preserva** (é global, não por sessão) | **Sim** (crítico) |
| `auth_info_baileys_<sessionId>.db` (+ `-wal`/`-shm`) | `src/sqliteAuthState.js` | Credenciais/chaves de auth de cada sessão | **Apaga** | **Apaga** | **Sim** (crítico) |
| `webhooks.json` | `src/whatsapp/persistence.js` | URL + secret de webhook por sessão | **Preserva** (entrada da sessão) | **Remove** a entrada da sessão | **Sim** (sensível) |
| `session_settings.json` | `src/whatsapp/persistence.js` | `showOnline`, modo de botões, timeout | **Preserva** (entrada da sessão) | **Remove** a entrada da sessão | Sim |
| `labels_<sessionId>.json` | `src/whatsapp/persistence.js` | Etiquetas conhecidas por sessão | **Preserva** (arquivo) | **Remove** o arquivo | Sim |
| `label_assocs_<sessionId>.json` | `src/whatsapp/persistence.js` | Associações jid→labels (P2-2) | **Preserva** (arquivo) | **Remove** o arquivo | Sim |
| `uploads/` | `src/http/uploads.js` | Arquivos temporários de upload (GC) | Não afeta | Não afeta | **Não** (efêmero) |

> Diferença chave: `resetSession` só remove o **SQLite de auth** (e limpa o estado em
> memória da sessão); `deleteSession` remove o SQLite de auth **e** os dados JSON da
> sessão (webhooks/settings/labels/`label_assocs`). Nenhum dos dois toca em
> `global_directory.db`.

Regras:

- `auth_info_baileys_*.db` e `global_directory.db` rodam em **WAL**. O arquivo `-wal`
  pode estar grande enquanto houver conexões ativas; ele é checkpointado e truncado no
  shutdown gracioso (`wal_checkpoint(TRUNCATE)` + `close()`).
- `webhooks.json` pode conter `secret` por sessão. **Nunca** versionar nem compartilhar
  esse arquivo. GitHub Actions/Docker ignoram esses arquivos via `.gitignore`/`.dockerignore`.
- `uploads/` é limpo periodicamente (`UPLOAD_ORPHAN_TTL_MS`, padrão 1h) e **não** deve
  ser copiado em backups.

---

## 2. Deploy, restart e rollback

### 2.1 Pré-requisitos

- Acesso SSH ao host e ao usuário que roda o PM2.
- `.env` de produção presente no host **e nunca** versionado.
- `NODE_ENV=production` com `API_KEY`/`API_KEYS` e `CORS_ORIGINS` definidos
  (senão a API responde 503 fail-closed e o CORS bloqueia cross-origin).

### 2.2 Fluxo seguro de deploy (janela de manutenção curta)

```bash
# 1) Vá para o diretório do projeto e confira estado limpo
cd /opt/baileys-api
git status --short            # nada de .db/.env/webhooks.json untracked pendente
git fetch --tags origin

# 2) Crie uma tag de backup do commit em produção (rollback rápido)
git tag backup-pre-deploy-$(date +%Y%m%d-%H%M)
git push origin --tags        # opcional: guardar a tag no remoto

# 3) Atualize o código
git checkout main
git pull --ff-only origin main

# 4) Instale dependências de produção (better-sqlite3 compila nativo)
npm ci --omit=dev

# 5) Valide sintaxe e ciclos ANTES de reiniciar (rápido, não toca em dados)
npm run check
npm run check:cycles

# 6) Backup do estado persistido (ver seção 6) antes do restart
# 7) Reinicie com shutdown gracioso
pm2 restart baileys-api

# 8) Verifique saúde
curl -fsS http://127.0.0.1:3000/health
# Prontidão (dependências: uploads + SQLite + não estar desligando)
curl -fsS http://127.0.0.1:3000/ready
```

> **Nota sobre `pm2 reload` vs `restart`:** com `instances: 1`, `pm2 reload` e
> `pm2 restart` têm o mesmo efeito (reprocessa o app). Use `pm2 restart baileys-api`.
> **Não** use `pm2 reload` em cluster multinúcleo — não é o modo suportado aqui.

### 2.3 Verificação pós-deploy

```bash
# Liveness (público, sem auth): deve retornar 200 + uptimeSec/timestamp
curl -fsS http://127.0.0.1:3000/health

# Readiness (público, sem auth): 200 só quando uploads + SQLite estão saudáveis
curl -fsS http://127.0.0.1:3000/ready

# Métricas (autenticado): exige API key no header
curl -fsS -H "x-api-key: $API_KEY" http://127.0.0.1:3000/api/metrics

# Logs em tempo real (format json em produção)
pm2 logs baileys-api --lines 100

# Status e memória
pm2 status
pm2 describe baileys-api | grep -Ei "status|restarts|memory|uptime"
```

Critérios de saúde:

- `/health` → `200` com `status: "ok"` e `uptimeSec` crescendo.
- `/ready` → `200` com `status: "ready"`; `503`/`"not_ready"` durante shutdown ou
  se `UPLOADS_DIR` estiver inacessível ou o SQLite falhar (ver §4).
- `/api/metrics` → `200` (401 se faltar chave; 503 se produção sem chave).
- Logs com `boot.listening` e `session.auto_connect` sem `session.auto_connect_failed` em série.
- Sessões conectadas (`sessions.connected`) coerente com o esperado.

### 2.4 Rollback

```bash
# Opção A: voltar para a tag de backup do deploy
git checkout backup-pre-deploy-<AAAAmmdd-HHMM>
npm ci --omit=dev
pm2 restart baileys-api
curl -fsS http://127.0.0.1:3000/health

# Opção B: reverter um merge específico no main
git revert -m 1 <merge_commit>
```

> O rollback de código **não** reverte dados. Se o backup incluiu os `.db`, restaure-os
> com o serviço **parado** (ver seção 6). Prefira rollback de código; restaure dados só
> se houver corrupção comprovada.

---

## 3. Troubleshooting prático

### 3.1 Sessão em `paused` / `reconnecting`

Sintomas: `/api/:sessionId/status` ou `/api/metrics` mostram estado interno
`reconnecting`/`close`; logs com `connection.close` e reinício de backoff.

Causas típicas e ações:

1. **Queda de rede/WhatsApp:** o `connectionHandler` reconecta com backoff exponencial
   (base ~3s, teto 5min, até `RECONNECT_MAX_ATTEMPTS`=8). Aguarde a reconexão; não reinicie
   o processo imediatamente.
2. **`loggedOut`/401** (sessão banida/removida no celular): a API chama `resetSession`,
   que fecha socket + SQLite de auth e **apaga apenas** o SQLite de auth
   (`auth_info_baileys_<sessionId>.db`, `-wal`, `-shm`). O reset **preserva** para o
   próximo QR: `webhooks.json`, `session_settings.json`, `labels_<sessionId>.json` e
   `label_assocs_<sessionId>.json`. Reconecte pelo painel ou `GET /api/:sessionId/qr` e
   escaneie novamente.
   - Para remover **também** o estado da sessão use a exclusão definitiva
     `DELETE /api/:sessionId/session` (ou `DELETE /instance/delete/:instance`), que chama
     `deleteSession`: além do SQLite de auth, remove as entradas da sessão em
     `webhooks.json`, `session_settings.json`, `labels_<sessionId>.json` e
     `label_assocs_<sessionId>.json` (via `persistence.resetSessionData`) e limpa o estado
     em memória (ACKs, métricas de webhook, tokens SSE). A tabela da seção 1.2 lista o
     destino de cada arquivo.
3. **Reconexões em loop:** verifique estabilidade da VPS e proxies. Se persistir,
   `pm2 restart baileys-api` (o boot reconecta sessões com concorrência limitada
   `BOOT_CONNECT_CONCURRENCY`=2, `BOOT_CONNECT_STAGGER_MS`=750).

```bash
pm2 logs baileys-api --lines 200 | grep -Ei "reconnect|close|loggedOut|reset"
```

### 3.2 `Bad MAC`

Sintomas: erros `Bad MAC` nos logs do Baileys em mensagens recebidas.

Causa: dessincronização de chaves de sessão do Baileys (comunidade Baileys; geralmente
transitório). Ações:

1. **Não é falha da API** — normalmente o próprio Baileys se recupera em novas mensagens.
2. Se o **envio** de mensagens começar a falhar em série: reconecte a sessão (logout+connect)
   ou faça `DELETE /api/:sessionId/session` + novo QR **apenas** se a sessão estiver inutilizável.
3. Evite múltiplos sockets para o **mesmo** número em máquinas diferentes (causa Bad MAC
   recorrente). Confirme `instances: 1` no PM2.

### 3.3 Crescimento de WAL

Sintomas: `*.db-wal` grande por muito tempo; disco enchendo.

O WAL é normal em operação, mas cresce se há checkpoints raros ou leitores longos.

```bash
# Ver tamanho dos WAL (apenas metadados)
ls -la *.db-wal *.db-shm 2>/dev/null | awk '{print $9, $5}'

# Checkpoint manual seguro: exige PARAR o serviço (evita concorrência com sockets)
pm2 stop baileys-api
node -e "const D=require('better-sqlite3');for(const f of require('fs').readdirSync('.').filter(x=>x.endsWith('.db'))){try{const d=new D(f);d.pragma('wal_checkpoint(TRUNCATE)');d.close();console.log('checkpoint ok:',f);}catch(e){console.log('skip:',f,e.message);}}"
pm2 start baileys-api && pm2 save
```

Ações preventivas:

- Garanta que o processo encerre **graciosamente** (não `pm2 kill`/`kill -9`): o shutdown
  faz checkpoint+truncate. `kill_timeout: 15000` no ecosystem já é o correto.
- Reinícios frequentes por `max_memory_restart` podem acumular WAL; investigue memória.

### 3.4 Erros de CORS / API key

| Sintoma | Causa provável | Correção |
|---|---|---|
| `503` em `/api/*` | `NODE_ENV=production` **sem** `API_KEY`/`API_KEYS` (fail-closed) | Definir `API_KEYS` no `.env` e `pm2 restart` |
| `401` "API key ausente/inválida" | Header faltando/errado | Enviar `x-api-key: <chave>` ou `Authorization: Bearer <chave>` |
| Browser bloqueado por CORS | Origem fora de `CORS_ORIGINS` em produção | Adicionar origem exata (sem barra final) em `CORS_ORIGINS` |
| Aviso de boot sobre CORS | Produção sem `CORS_ORIGINS` | Configurar allowlist |
| Webhooks servidor-servidor OK, browser não | CORS só afeta browser | Nada a fazer; sem `Origin` é sempre aceito |

```bash
# Testar chave (não ecoa a chave no histórico; use variável de ambiente)
curl -fsS -H "x-api-key: $API_KEY" http://127.0.0.1:3000/api/sessions
```

> Requisições **sem** header `Origin` (PHP/Laravel, cURL, healthchecks) são sempre aceitas.
> A lista de API keys (`API_KEYS`/`API_KEY`) é **CSV**; `API_KEY` é alias legado.

### 3.5 SSE no painel

Sintomas: painel não recebe eventos em tempo real; `EventSource` falha com 401/429.

Fluxo de auth do SSE (P0-3):

1. O painel faz `POST /api/sse-token` (com header de API key) e recebe um token efêmero
   (uso único, TTL ~60s).
2. Abre `GET /api/atendimento-events/stream?sseToken=<token>` (header OR token de query;
   a API key **permanente nunca** é aceita na query).
3. Cada reconexão pede um **novo** token.

Diagnóstico:

- **401**: token expirado/usado → reconexão deve pedir novo token; se persistir, verifique
  se o painel está com a API key configurada (localStorage) e se `/api/sse-token` responde.
- **429 `SSE_MAX_CLIENTS`**: excedeu `SSE_MAX_CLIENTS` (padrão 50) conexões simultâneas →
  feche abas/duplique clientes ou aumente o limite com cautela.
- Verifique `sse.activeClients` em `/api/metrics`.

### 3.6 Webhooks falhando

Sintomas: eventos não chegam ao sistema de destino; `webhooks.failed`/`dropped` em
`/api/metrics`.

A fila em memória (P1-2):

- Concorrência `WEBHOOK_MAX_CONCURRENCY` (8); retry com backoff+jitter só para erro
  transitório (rede/timeout/HTTP 408/429/5xx); 4xx permanentes e SSRF **não** retentam.
- Fila limitada (`WEBHOOK_MAX_QUEUE_SIZE`=500); excedente é descartado (`dropped`).
- A fila é **em memória**: um `pm2 restart` descarta itens pendentes (sem DLQ). Com
  destinos lentos, prefira alertar via `webhooks.queued`/`dropped`.

Checklist:

1. **URL do destino** acessível a partir da VPS? Teste manual com `curl -I` (sem expor
   o secret no histórico; leia a URL do `webhooks.json` localmente).
2. **SSRF:** hosts em loopback/rede privada só são aceitos se listados em
   `WEBHOOK_ALLOWED_HOSTS` (metadata de cloud é sempre bloqueado). 400/`SSRF_*` no cadastro
   indica URL bloqueada.
3. **Assinatura:** se `WEBHOOK_SECRET`/secret por sessão está configurado, o destino precisa
   validar `x-webhook-secret` (modo `simple`) ou HMAC-SHA256 do corpo (modo `hmac`).
4. **Métricas:** `GET /api/metrics` → `webhooks.lastError`/`lastErrorAt` (mensagem curta,
   sem secrets) e `queued`/`active`/`dropped`.
5. **Fallback:** `WEBHOOK_FALLBACK_URL`/`WEBHOOK_URL` só são usados para sessões **sem**
   webhook próprio e com `WEBHOOK_FALLBACK_ENABLED=true`.

> ✅ **Q-1 corrigido (P3-1A):** `POST /webhook/set/:instance` (camada Evolution) voltou a
> funcionar — o `require` de `assertSafeWebhookUrl` foi restaurado em
> `src/evolution/webhooks.js`. URL pública válida → **200** `{ status:"SUCCESS" }`; URL de
> metadata/loopback fora da allowlist → **400** `{ status:"ERROR" }` (anti-SSRF). Regressão
> coberta por `tests/p31.evolution-webhook.test.js`.

---

## 4. Saúde, métricas e logs

- **`GET /health`** (público): `200` com `{ success, status: "ok", apiKeyRequired, uptimeSec, timestamp }`;
  `503` com `status: "shutting_down"` durante o desligamento.
- **`GET /ready`** (público, P3-2C): readiness operacional. Responde `200`
  `{ success: true, status: "ready", checks: { shutdown, uploads, sqlite }, timestamp }`
  somente quando **não** está desligando, o `UPLOADS_DIR` existe e é acessível
  (leitura/escrita) e o SQLite do diretório global responde (`SELECT 1`). Caso
  contrário `503` com `status: "not_ready"` e o `checks` correspondente em `ok: false`.
  Não expõe caminhos de filesystem, chunks nem secrets. Use-o como probe de
  *readiness* (balanceador/healthcheck que decide enviar tráfego); use `/health`
  como *liveness* (reinício do processo).
- **`GET /api/metrics`** (autenticado): uptime, `pid`, versão Node, memória
  (rss/heap), sessões por estado (sem identificadores), `sse.activeClients`, métricas de
  webhooks (sanitizadas) e status de `uploads`. **Nunca** inclui secrets nem JIDs.
- **Logs**: `pino`/`LOG_FORMAT=json` em produção (uma linha por evento) com redação
  automática de `secret`, `apikey`, `authorization`, `token`, `password` e `X-Request-Id`
  por requisição. `WA_LOG_LEVEL` controla o ruído interno do Baileys (padrão `error`).

```bash
pm2 logs baileys-api            # tempo real
pm2 logs baileys-api --json     # formato estruturado
pm2 flush baileys-api           # limpar logs antigos (cuidado: perde histórico)
```

---

## 5. Backup e restauração

### 5.1 O que salvar

- `global_directory.db` (crítico).
- `auth_info_baileys_*.db` de cada sessão (crítico — recriar exige novo QR).
- `webhooks.json`, `session_settings.json`, `labels_*.json`, `label_assocs_*.json` (config).
- O `.env` de produção (guardado **fora** do repositório, em cofre de segredos).

Não salvar: `uploads/`, `node_modules/`, logs, arquivos `-wal`/`-shm` ganham tratamento
especial (ver abaixo).

### 5.2 Como tirar backup SQLite com segurança

SQLite em WAL **não deve** ser copiado "cru" com conexões ativas — o `-wal` pendente
ficaria fora. Duas abordagens seguras:

**A) Checkpoint + cópia com o serviço parado (mais simples e consistente):**

```bash
pm2 stop baileys-api
STAMP=$(date +%Y%m%d-%H%M)
tar czf "/backups/baileys-$STAMP.tgz" \
    global_directory.db auth_info_baileys_*.db \
    webhooks.json session_settings.json \
    labels_*.json label_assocs_*.json
pm2 start baileys-api && pm2 save
```

**B) Backup online consistente via `.backup` do SQLite (sem parar o serviço):**

```bash
STAMP=$(date +%Y%m%d-%H%M)
mkdir -p "/backups/db-$STAMP"
for f in global_directory.db auth_info_baileys_*.db; do
  [ -e "$f" ] || continue
  node -e "const D=require('better-sqlite3');const s=new D(process.argv[1],{readonly:true});s.backup(process.argv[2]).then(()=>{s.close();console.log('ok',process.argv[1])}).catch(e=>{console.error(e.message);process.exit(1)})" "$f" "/backups/db-$STAMP/$f"
done
cp webhooks.json session_settings.json labels_*.json label_assocs_*.json "/backups/db-$STAMP/" 2>/dev/null
```

> Os arquivos de backup contêm **segredos e dados pessoais**. Guarde em volume criptografado,
> com permissões restritas (`chmod 600`, dono = usuário do serviço) e retenção definida (LGPD).

**C) Script pronto `scripts/backup.sh` (backup online + rotação, P3-2C):**

Automatiza a abordagem **B** para todos os `.db` (`.backup` do better-sqlite3, sem parar o
serviço), copia os JSONs de configuração, aplica `chmod 600` nos artefatos e faz rotação.

```bash
# Padrão: destino ./backups, mantém 7 cópias
scripts/backup.sh

# Configurável por ambiente
BACKUP_DIR=/backups RETENTION=14 scripts/backup.sh

# Agendamento diário (crontab do usuário do serviço), ex. 03:15
15 3 * * * cd /opt/baileys-api && BACKUP_DIR=/backups scripts/backup.sh >>/var/log/baileys-backup.log 2>&1
```

- `BACKUP_DIR` (padrão `./backups`), `RETENTION` (padrão `7`; `0` desativa a rotação),
  `BASE_DIR` (padrão a raiz do projeto).
- Cada execução cria `$BACKUP_DIR/baileys-<AAAmmdd-HHMMSS>/` com os `.db` (backup online
  consistente) e os JSONs de configuração, tudo com permissão `600`.
- Não inclui `uploads/` (efêmero) nem `node_modules/`. Mantenha `$BACKUP_DIR` fora do
  repositório (ou ignore-o) por conter segredos.

### 5.3 Restauração

```bash
pm2 stop baileys-api
# Remova o estado atual (após confirmar backup): .db, -wal, -shm e JSONs
mv auth_info_baileys_*.db* global_directory.db* /tmp/opencode/estado-antigo/ 2>/dev/null
tar xzf /backups/baileys-<STAMP>.tgz -C /opt/baileys-api
# Garanta permissões do dono do serviço
pm2 start baileys-api && pm2 save
curl -fsS http://127.0.0.1:3000/health
```

Boa prática: **teste a restauração** periodicamente em ambiente isolado (nunca em produção
sem backup prévio).

---

## 6. Checklist rápido (cola)

- [ ] `.env` presente, com `API_KEYS`/`CORS_ORIGINS` em produção.
- [ ] `instances: 1` no PM2; nunca cluster.
- [ ] Deploy: tag de backup → `npm ci --omit=dev` → `npm run check` → `pm2 restart` → `/health`.
- [ ] Readiness: `curl -fsS /ready` → `200 "ready"` (uploads + SQLite + não desligando).
- [ ] Encerramento sempre gracioso (`pm2 restart`/`stop`, nunca `kill -9`).
- [ ] Backup: SQLite via `.backup` ou com serviço parado; nunca copiar `-wal` solto.
  Automatize com `scripts/backup.sh` (`BACKUP_DIR`/`RETENTION`).
- [ ] Diagnóstico: `/health`, `/api/metrics`, `pm2 logs`, tamanho dos `*.db-wal`.
