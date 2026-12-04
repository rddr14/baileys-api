# Revisão dos ajustes de reconexão / Bad MAC — 2026-12-02

> Revisão do código já aplicado em `src/whatsapp.js`. Sintaxe validada (`node -c` OK em
> `whatsapp.js`, `routes.js`, `evolutionRoutes.js`). As sugestões abaixo são **melhorias** —
> a base está correta e pode ir para produção.

## Veredito

✅ **Fases A (parcial) e B implementadas corretamente.** O loop de reconexão foi domado de forma
sólida. Faltam itens da Fase A (contador de Bad MAC) e Fase C (re-emparelhamento), além de alguns
refinamentos de robustez.

## O que está bom (não mexer)

| Item | Local | Observação |
|---|---|---|
| Backoff exponencial + jitter ±20% | `computeReconnectDelayMs` `src/whatsapp.js:71-77` | Teto 5min, `2^(attempt-1)` correto |
| Constantes centralizadas | `src/whatsapp.js:27-33` | `RECONNECT_MAX_ATTEMPTS` via env |
| Log do `statusCode` + `reasonName` | `src/whatsapp.js:1143-1150` | Inclui timestamp ISO, msg e tentativas |
| Reset por conexão estável (>60s) | `src/whatsapp.js:1179-1187` | Guarda com `sock === sock` para não zerar socket obsoleto |
| Pausa após N tentativas | `src/whatsapp.js:1154-1156` | `connectionStatus='paused'`, log aponta rota `/start` |
| Não silenciar mais o logger | `src/whatsapp.js:33, 1090, 1094` | `WA_LOG_LEVEL` configurável |
| Versão WA pinada + cache 6h | `getCachedBaileysVersion` `src/whatsapp.js:40-55` | Resolve divergência v2.3000.1043 vs .1056 |
| Guarda anti-socket-obsoleto | `src/whatsapp.js:1123` | Evita duplo disparo de eventos |

## Melhorias sugeridas (priorizadas)

### 🔴 Alta — Fase A3 não implementada: contador de Bad MAC
O plano previa contar `Bad MAC` por sessão, mas **não há nenhum `badMacCount` no código**
(confirmado por grep). Com logger em `error`, o Baileys pode emitir `Bad MAC` mas sem correlação
por sessão nem agregação.

**Sugestão:** no handler `messages.upsert` (`src/whatsapp.js:781`), envolver a decifragem/processamento
em `try/catch`; se a mensagem de erro contiver `Bad MAC`/`bad mac`:
```js
currentSession.badMacCount = (currentSession.badMacCount || 0) + 1;
if (currentSession.badMacCount % 50 === 0) {
  console.warn(`[${sessionId}] Bad MAC acumulado: ${currentSession.badMacCount} (sessão possivelmente dessincronizada)`);
}
```
Expor `badMacCount` em `listSessionsWithInfo` (`src/whatsapp.js:1257`) ao lado de `reconnectAttempts`.

### 🔴 Alta — Tratar `DisconnectReason.restartRequired` (515) especialmente
Hoje todo `close` que não é `loggedOut` entra no **mesmo** fluxo de reconexão com backoff. Mas o
código `515 (restartRequired)` é **esperado** no handshake inicial (especialmente após re-emparelhar)
e **não deve** contar como "tentativa falha" nem sofrer backoff longo.

**Sugestão:** em `src/whatsapp.js:1149`, antes de incrementar tentativas:
```js
if (statusCode === DisconnectReason.restartRequired) {
    // reconecta imediatamente, sem incrementar reconnectAttempts nem backoff
    connectToWhatsApp(sessionId, { isReconnect: true }).catch(...);
    return;
}
```
Isso evita que reconexões legítimas de handshake consumam as 8 tentativas e pausem a sessão.

### 🟡 Média — `isConnecting` pode travar o `/start` em estado `paused`
Ao pausar (`src/whatsapp.js:1155`), `connectionStatus='paused'` mas a guarda de entrada
(`src/whatsapp.js:1035-1040`) só libera se `connectionStatus !== 'connected'` **e** `!isConnecting`.
No `close`, `isConnecting` foi setado `false` (linha 1137), então `/start` funciona — **porém** se
uma reconexão estava no meio (timer disparou, `connectToWhatsApp` setou `isConnecting=true` e então
falhou antes do `try`), a sessão pode ficar `isConnecting=true` permanentemente e o `/start`
retorna o socket antigo (`return existing.sock`, possivelmente `null`).

**Sugestão:** no `catch` de `connectToWhatsApp` (`src/whatsapp.js:1199-1205`) já reseta `isConnecting=false`
— ok. Adicionar, no início, uma saída explícita para `paused`:
```js
if (existing?.connectionStatus === 'paused') {
    // a chamada /start manual deve forçar reconexão
    existing.reconnectAttempts = 0;
}
```
E garantir que `/start` (`src/routes.js:152`) logue o `connectionStatus` resultante no retorno, para o
operador saber se foi para `connecting` ou ficou `connected`.

### 🟡 Média — `loggedOut` deve resetar contador e expor claramente
Em `src/whatsapp.js:1170-1173`, o `loggedOut` faz `resetSession` (correto). Mas o `reconnectAttempts`
não é mencionado — `resetSession` apaga `sessions[sessionId]` inteiro, então ok. **Sugerir** logar o
motivo completo antes do reset para auditoria: `console.log('[x] loggedOut (401) — credenciais serão limpas.')`.

### 🟡 Média — Fase C (re-emparelhamento) ausente
Não há rotina para limpar estado Signal corrompido (`Bad MAC` persistente). Mesmo com backoff, uma
sessão em `Bad MAC` crônico vai cair em `paused` repetidamente.

**Sugestão:** adicionar rota administrativa `POST /:sessionId/reset` (ou aproveitar `resetSession`)
que faça backup do `.db`, chame `deleteSQLiteSession`, limpe `sessions[sessionId]` e retorne o QR novo
via `connectToWhatsApp` + `getQrCode`. Ver `resetSession` (`src/whatsapp.js:1452`) que já faz logout +
`deleteSQLiteSession` — falta apenas **backup antes** e **re-trigger do QR**.

### 🟢 Baixa — Jitter pode tornar `computeReconnectDelayMs` não-monotônico
`src/whatsapp.js:76` aplica `0.8 + random*0.4`. Em tentativas baixas (3s, 6s) o jitter é aceitável,
mas convém **piso** maior (ex.: `Math.max(delay, 2000)`) para a tentativa 1 não cair em ~2.4s
agressivo demais. Opcional.

### 🟢 Baixa — Visibilidade do estado `paused` na listagem
`listSessionsWithInfo` (`src/whatsapp.js:1249-1259`) já expõe `reconnectAttempts` e
`lastDisconnectReason` — bom. Adicionar `badMacCount` (ver item 🔴 Alta) completa o painel.

## Checklist de validação pós-ajuste

1. [ ] Log mostra `statusCode=…(reasonName)` em cada queda (✅ implementado).
2. [ ] Intervalo entre reconexões **cresce** (3s→6s→12s→…→300s) — confirmar em log `Agendando reconexão #N`.
3. [ ] Sessão que cai sem estabilizar entra em `paused` após 8 tentativas.
4. [ ] `POST /:sessionId/start` retoma uma sessão `paused`.
5. [ ] `515 (restartRequired)` **não** pausa a sessão (após aplicar melhoria 🔴 Alta).
6. [ ] Mensagem de entrada real (`fromMe:false`) gera `messages.upsert` e chega ao Apache da agape
       (validação final que o problema original foi resolvido).
7. [ ] Restarts/hora do PM2 caíram drasticamente (métrica antes vs depois).

## Conclusão

A base (**backoff + logging + pausa + versão pinada**) está boa para subir. Antes de considerar o
caso `evanderson` "resolvido", faltam **duas** coisas:
- medir `Bad MAC` por sessão (item 🔴 Alta A3) para confirmar se ele ainda persiste após o fix;
- se persistir, executar a **Fase C** (re-emparelhamento da evanderson com backup).
O item 🔴 `restartRequired` é o risco operacional mais provável de causar `paused` indevido e vale
aplicar junto.
