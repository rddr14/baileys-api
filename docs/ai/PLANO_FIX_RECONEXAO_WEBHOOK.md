# Plano — Corrigir loop de reconexão (Bad MAC) que derruba entrega de webhook

> Status: **PLANO — NÃO EXECUTADO**. Documento para revisão antes da implementação.

## Contexto

A sessão `evanderson` (e, na verdade, **todas** as sessões) está num loop de reconexão
automática a cada ~25 segundos. A consequência observada: mensagens de **entrada**
(`fromMe: false`) não chegam ao webhook `/api/whatsapp/webhook` do backend da agape.

### Evidências coletadas

| Métrica | Valor |
|---|---|
| Quedas da `evanderson` | 2.692 em ~68.628s de uptime → 1 a cada **~25s** |
| Quedas `quark_alertas` | 3.208 → 1 a cada **~21s** |
| Erros `Bad MAC` (log de erro) | 440 (`Session error:Error: Bad MAC`) |
| Padrão | Global: `quark_vendas2`, `viviane`, `agape`, `quark_financeiro`, `gratia` também ciclam |
| Webhook no Apache da agape | **0** requisições após 11:41:57 (10:41:57 UTC) — endpoint responde 200 a axios/curl |
| Versões WA em uso | `v2.3000.1043857760` (20.470x) e `v2.3000.1056491763` (189x) — divergente |

### Causa raiz (em ordem de impacto)

1. **`Bad MAC` — dessincronização das chaves Signal.** A camada criptográfica da sessão
   ficou inconsistente com o servidor do WhatsApp. Mensagens de entrada não decifram →
   conexão cai → mensagem não chega ao handler `messages.upsert` → webhook de entrada não dispara.
   O disparo de `messages.upsert` visto nos logs às 10:43 era de **saída** (`fromMe: true`), por isso
   não corresponde a uma requisição real no Apache da agape.
2. **Reconexão sem backoff** (`src/whatsapp.js:1082-1093`): intervalo fixo de 3000ms, sem teto,
   sem limite de tentativas, sem reset. Em ~19h gerou milhares de ciclos, agravando rate-limit do
   WhatsApp e o próprio `Bad MAC`.
3. **Observabilidade cega**: logger `pino({ level: 'silent' })` (`src/whatsapp.js:1030`) silencia
   `Bad MAC`; e `console.log` da queda (`src/whatsapp.js:1080`) **não imprime o `statusCode`**
   (`lastDisconnect?.error?.output?.statusCode`) nem o payload — impossível saber se é 401/515/428.

## Objetivo

1. Identificar com precisão a causa de cada queda (statusCode real).
2. Parar o loop martelando: backoff exponencial + pausa após falhas consecutivas.
3. Tratar o `Bad MAC` (a causa funcional): re-emparelhamento controlado da sessão afetada.

## Arquivos afetados

- `src/whatsapp.js` — núcleo (conexão, reconexão, logging de queda).
- `src/sqliteAuthState.js` — usado para re-emparelhamento (`deleteSQLiteSession`).
- (Sem mudança em `src/routes.js` / `src/evolutionRoutes.js` — webhook já está correto.)

## Símbolos relevantes existentes

- `connectToWhatsApp(sessionId)` — `src/whatsapp.js:979`
- bloco `connection.update` — `src/whatsapp.js:1060-1111`
- `resetSession(sessionId)` — `src/whatsapp.js:1365` (logout + `deleteSQLiteSession`)
- `useSQLiteAuthState` / `deleteSQLiteSession` — `src/sqliteAuthState.js` (import em `whatsapp.js:18`)
- `DisconnectReason` — import em `src/whatsapp.js:3`
- `sessions[sessionId]` — objeto com `reconnectTimer`, `connectionStatus`, `isConnecting`, `sock`, `store`, `authDb`

---

## Fase A — Observabilidade (sem risco, fazer primeiro)

### A1. Logar o motivo real da queda
Em `src/whatsapp.js:1076-1080`, antes/durante o `connection === 'close'`, incluir:

```js
const statusCode = lastDisconnect?.error?.output?.statusCode;
const reasonName = Object.keys(DisconnectReason).find(k => DisconnectReason[k] === statusCode) || 'unknown';
console.log(`[${sessionId}] Conexão fechada. statusCode=${statusCode} (${reasonName}) msg=${lastDisconnect?.error?.message || '-'} reconectar=${shouldReconnect}`);
```

### A2. Não silenciar `Bad MAC`
Trocar `pino({ level: 'silent' })` de `src/whatsapp.js:1030` por um logger que capture
erros de decifragem a um nível controlado por env:

- Criar instância única por processo: `const waLogger = pino({ level: process.env.WA_LOG_LEVEL || 'error' })`.
- Aplicar em `makeWASocket({ logger: waLogger })` (linha 1030) e em
  `makeCacheableSignalKeyStore(state.keys, waLogger)` (linha 1034).
- **Cuidado:** `Bad MAC` é emitido pelo logger interno do Baileys no evento de mensagem; sem
  filtro pode virar spam. Opção: manter nível `error` mas **deduplicar** via contador por sessão
  (ver A3) em vez de mexer no logger — escolher a opção menos arriscada na implementação.

### A3. Contador de Bad MAC por sessão
Adicionar em `sessions[sessionId]` um campo `badMacCount`. Se a escolha for interceptar, envolver
o handler de `messages.upsert` (`src/whatsapp.js:730`) num `try/catch` que incrementa o contador
quando o erro de decifra contiver `Bad MAC`. Logar agregado a cada N ocorrências:
`console.warn('[evanderson] Bad MAC acumulado: N')`.

**Critério de saída da Fase A:** após subir, log deve mostrar o `statusCode`/`reasonName` real de
cada queda. Isso diz se a queda é `401 (loggedOut)`, `515 (restartRequired)`, `428 (connectionClosed)`,
etc., e orienta o resto.

---

## Fase B — Parar o loop de reconexão (backoff + pausa)

### B1. Estado de reconexão por sessão
Adicionar a `sessions[sessionId]` em `connectToWhatsApp` (`src/whatsapp.js:995-1004`):
- `reconnectAttempts: 0`
- `stableTimer: null` (marca "conexão estável" após abrir por X segundos)

### B2. Backoff exponencial com teto
Substituir o `setTimeout(..., 3000)` fixo (`src/whatsapp.js:1085-1092`) por:

```
delay = min(BASE * 2^attempts, MAX)   // BASE=3000ms, MAX=300000ms (5min)
```

- Aplicar `± jitter` (ex.: ±20%) para evitar sincronização entre sessões.
- Incrementar `reconnectAttempts` a cada tentativa.

### B3. Reset do contador em conexão estável
No ramo `connection === 'open'` (`src/whatsapp.js:1098-1110`):
- Iniciar `stableTimer` de ~60s. Se a conexão permanecer aberta, zerar `reconnectAttempts = 0`.
- Se cair antes disso, **não** zerar (conexão não foi estável).

### B4. Pausa após falhas consecutivas
Se `reconnectAttempts >= MAX_ATTEMPTS` (ex.: 8 sem atingir estabilidade):
- Marcar `connectionStatus = 'paused'`.
- **Parar de reconectar automaticamente**; logar
  `console.error('[evanderson] Reconexão pausada após N tentativas. Requer ação (ex.: re-emparelhar).')`.
- Expor uma rota/função de "retomar" (reaproveitar `connectToWhatsApp`, que já reseta estado).
  *(opcional; pode ser manual via restart ou próximo item)*

**Critério de saída da Fase B:** número de quedas por hora cai de forma drástica; sessões que
realmente estão quebradas entram em `paused` em vez de martelar a cada 25s.

---

## Fase C — Corrigir o `Bad MAC` (re-emparelhamento controlado)

`Bad MAC` persistente geralmente **não** se resolve só reconectando: as chaves Signal no SQLite
estão corrompidas. O caminho robusto é limpar o estado de autenticação e gerar QR novo.

### C1. Procedimento por sessão afetada (ex.: evanderson)
1. **Backup** do estado: copiar `auth_info_baileys_evanderson.db` (+ `-wal`/`-shm`) para
   `auth_info_baileys_evanderson.db.bak-<timestamp>`.
2. Parar a reconexão da sessão (após Fase B já existe o `paused`; ou logar).
3. Limpar via `resetSession('evanderson')` (`src/whatsapp.js:1365`) — que chama `logout` +
   `deleteSQLiteSession`. Alternativa manual: `deleteSQLiteSession(sessionId, BASE_DIR)`.
4. Reiniciar/limpar memória da sessão (`delete sessions[sessionId]`).
5. Regerar QR: chamar `connectToWhatsApp('evanderson')` e capturar `qrCodeUrl`
   (`getQrCode`) para o operador escanear no celular da conta.

> **Destrutivo** (exige escanear QR novamente). Executar **somente com confirmação explícita** e
> **um por um**, começando pela evanderson. Se resolver, replicar nas demais sob demanda.

### C2. Avaliar a divergência de versão WA
Há duas versões em uso. Investigar `src/whatsapp.js:1029` (origem de `version`): garantir versão
**pinada consistente** (ou `fetchLatestBaileysVersion()` em cache de processo) para não misturar
`v2.3000.1043857760` e `v2.3000.1056491763`, que pode provocar handshakes inconsistentes e
contribuir para `Bad MAC`.

---

## Fase D — Validação end-to-end

1. Subir com `WA_LOG_LEVEL=error` e confirmar que o log mostra `statusCode/reasonName` em cada queda (A1).
2. Confirmar que o intervalo entre reconexões cresce (backoff) e que sessões quebradas entram em `paused` (B).
3. Re-emparelhar a evanderson (C), escanear QR, aguardar `Conexão estabelecida`.
4. Enviar uma mensagem **de outro celular para a conta evanderson** (`fromMe: false`).
5. Verificar nos logs do servidor Baileys: disparo de `messages.upsert` com `fromMe:false`.
6. Verificar no backend da agape (`webhook_event_logs` + `agapeauxiliadora.com.br.log`) que
   **agora chega** uma requisição POST em `/api/whatsapp/webhook` com evento de entrada.
7. Confirmar queda do restarts/hora no PM2 (métrica antes vs depois).

## Riscos e mitigações

| Risco | Mitigação |
|---|---|
| Re-emparelhamento derruba a sessão até alguém escanear QR | Fazer com backup + combinar janela com o operador |
| Logar `Bad MAC` sem filtro vira spam | Deduplicar/agregar por sessão (A3) em vez de logar cada ocorrência |
| Backoff longo atrasa recuperação de queda legítima e transitória | Backoff reiniciado em conexão estável >60s; teto de 5min |
| Pausa automática deixa sessão "morta" sem aviso | Log de erro claro + função de retomar/rota |

## Ordem de execução recomendada

1. **Fase A** (observabilidade) → subir → coletar `statusCode` real por ~30min.
2. **Fase B** (backoff + pausa).
3. Decidir a **Fase C** apenas para as sessões que continuarem em `Bad MAC` (começar pela evanderson).
4. **Fase D** de validação.

> A Fase A quase certamente vai revelar que o `statusCode` é estável (ex.: 515/428/401), o que
> confirma se a Fase C (re-emparelhamento) é obrigatória ou se ajustar `version`/pré-processamento
> resolve sem descartar a sessão.
