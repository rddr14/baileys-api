# Agenda Global de Contatos — `global_directory.db`

**Produto:** baileys-api  
**Versão:** 1.1.0 (pós blindagem da agenda global — fases 1 a 6)  
**Banco:** `/opt/baileys-api/global_directory.db` (SQLite WAL, compartilhado por todas as sessões)  
**Última atualização:** 12/12/2026

---

## 1. O que é

A Agenda Global é um cache **único e compartilhado** por todas as sessões do Baileys (`sessao_a`, `sessao_b`, `sessao_financeiro`, etc.). Ela armazena:

| Campo | Descrição |
|-------|-----------|
| `name` | Nome do contato (da agenda do aparelho, vCard, CRM ou manual) |
| `pushName` | pushName do WhatsApp |
| `crmName` | Nome do CRM (integração externa) |
| `lid` | Linked ID (contas vinculadas) |
| `isBusiness` | Conta WhatsApp Business |
| `updated_at` | Última gravação |
| `source_session` | Qual sessão gravou (novo, P3-3) |
| `source_type` | Origem: `agenda`, `vcard`, `message`, `manual` (novo, P3-3) |
| `expires_at` | Expiração TTL (novo, P3-3) |

---

## 2. Como os dados entram (fontes de gravação)

O diretório é populado automaticamente, **sem intervenção do usuário**:

| Fonte | Código | O que grava | TTL |
|-------|--------|-------------|-----|
| Sincronização de agenda do aparelho WhatsApp | `mergeContact()` → `upsertIdentity()` | Nome salvo na agenda do telefone | 30 dias |
| vCard recebido em mensagem | `extractVcardsFromMessage()` | Nome do cartão de visita (FN/vCard) | 7 dias |
| pushName / verifiedName de mensagem | `upsertIdentity()` (serviço de contatos) | Nome do perfil ou pushName da mensagem | 30 dias |
| Salvamento manual via API | `saveContactToWhatsApp()` | Nome digitado pelo usuário | Sem expiração |

> **Importante:** uma vez gravado, o nome **não é removido automaticamente** quando o contato é excluído ou renomeado no aparelho. Antes da P3-3, ele ficava para sempre.

### 2.1 Modelo isolado por sessão (fases 2 a 5)

A partir da blindagem da agenda global, os nomes privados **não** vivem mais em `identities`:

| Tabela | Conteúdo | Regra |
|--------|----------|-------|
| `identities` | Fatos globais da conta: `lid`, `push_name`, `verified_name`, `is_business` | Nunca recebe nome privado de sessão |
| `session_contacts` | Nomes privados por sessão (`addressbook_name`, `crm_name`, `crm_context`) | `PRIMARY KEY (session_id, phone_e164)`; hierarquia `manual > crm > agenda > vcard`; TTL por `expires_at` |
| `lid_pn_map` | Mapeamento LID ↔ telefone | Chave `br_ddd_last8` (DDD + 8 últimos dígitos) evita colisão entre DDDs (61 vs 11) |

Módulos novos (todos com testes temáticos em `tests/directory/`):

- `src/directoryPhone.js` — `canonicalizePhoneE164` e `extractBrDddLast8` (chave `br_ddd_last8`).
- `src/directorySanitizer.js` — `sanitizeContactName` (rejeita lixo/placeholders/telefone-como-nome) e `isSelfContamination`.
- `src/globalDirectorySessionRepo.js` — escrita segura por sessão (precedência `manual > crm > agenda > vcard`).
- `src/directoryDisplayName.js` — prioridade **única** de leitura de nome.
- `src/globalDirectoryCleanup.js` — limpeza segura preservando LIDs (ver seção 7).

**Reconciliação por UUID:** o sync completo da agenda gera `syncBatchId = crypto.randomUUID()` por lote, grava contatos válidos com `source_type = 'agenda'` e, ao final do lote, chama `reconcileSessionAgenda(sessionId, syncBatchId)` — removendo apenas registros `agenda` fora do lote atual, **preservando** `manual`, `crm` e contatos de outras sessões.

**Prioridade unificada de leitura** (`resolveDisplayName`, usada por `/profile`, `/group-members`, `/groups/:jid/participants`, `/directory/resolve/:query` e resolução em lote):

```js
sessionContact?.name || sessionDir?.addressbook_name || sessionDir?.crm_name
  || globalDir?.verified_name || sessionContact?.notify || globalDir?.push_name || null
```

Registros de sessão com `expires_at` vencido deixam de ser servidos **imediatamente** (filtro `(expires_at IS NULL OR expires_at > ?)` direto no SQL), sem esperar o cron.


---

## 3. Como os dados são lidos (prioridade)

Quando você acessa `GET /api/:sessionId/profile/:phone` ou `GET /api/:sessionId/group-members?groupId=...`:

1. O Baileys consulta o WhatsApp pelo contato/participante.
2. Chama `resolveParticipantIdentity()` em `src/whatsapp/identities.js`.
3. A ordem de prioridade do `name` (após correção em 12/12/2026):

```js
name: sessionContact?.name || sessionContact?.notify || dir?.name || null
```

Onde:
- `sessionContact` = contato na **agenda local da sessão** (`auth_info_baileys_<session>.db`)
- `dir` = registro na **agenda global** (`global_directory.db`)

**Antes da correção**, a ordem era:
```js
name: sessionContact?.name || dir?.name || sessionContact?.notify || null
```
Isso fazia com que um nome antigo do global sobrescrevesse o `notify` correto da sessão.

---

## 4. O problema do "nome grudado"

O `upsertIdentity()` (antes da P3-3) fazia:

```js
addressbook_name = validAddressbookName || existing.addressbook_name || null
```

Tradução: "se não vier um nome novo, mantém o nome antigo para sempre".

**Consequência:** um nome gravado uma vez (ex: "Fulano Exemplo") permanecia no banco mesmo após ser excluído ou renomeado na agenda do aparelho. Como o banco é **global** (compartilhado por todas as sessões), bastava **uma** sessão ter esse contato na agenda para que ele aparecesse para todas.

---

## 5. Melhorias aplicadas (12/12/2026)

| Melhoria | Arquivo | Descrição |
|----------|---------|-----------|
| Prioridade da sessão sobre o global | `src/whatsapp/identities.js` | `name` agora usa `sessionContact` antes de `dir?.name` |
| Colunas de rastreamento | `src/globalDirectorySchema.js` | `source_session`, `source_type`, `expires_at` |
| Regras de sobrescrita seguras | `src/globalDirectory.js` (`upsertIdentity`) | Uma sessão não apaga o nome gravado por outra |
| TTL por fonte | `src/whatsapp/contacts.js` | Agenda=30d, vCard=7d, message=30d, manual=sem expiração |
| Coluna `br_ddd_last8` no `lid_pn_map` | `src/globalDirectorySchema.js` | Chave DDD+8 dígitos sem colisão entre DDDs |
| Hierarquia `manual > crm > agenda > vcard` | `src/globalDirectorySessionRepo.js` | Escrita isolada por sessão |
| Reconciliação por UUID | `src/whatsapp/contactCapture.js` | Remove `agenda` fora do lote sem afetar `manual`/`crm` |
| Prioridade única de leitura | `src/directoryDisplayName.js` | `resolveDisplayName` usada por todas as rotas |
| Script de limpeza seguro | `src/globalDirectoryCleanup.js` + `scripts/cleanup-global-directory.js` | Expira `session_contacts`, preserva LIDs |

---

## 6. Como limpar nomes específicos

### Verificar um número

```bash
node -e '
const Database = require("better-sqlite3");
const db = new Database("/opt/baileys-api/global_directory.db", {readonly:true});
const phone = process.argv[2] || "5511999999999";
console.log(JSON.stringify(db.prepare("SELECT * FROM identities WHERE phone_e164 = ?").get(phone), null, 2));
db.close();
' 5511999999999
```

### Limpar um nome (definir como NULL)

```sql
UPDATE identities
SET addressbook_name = NULL,
    push_name = NULL,
    crm_name = NULL,
    verified_name = NULL
WHERE lower(addressbook_name) LIKE "%NOME A PROCURAR%"
   OR lower(push_name) LIKE "%NOME A PROCURAR%"
   OR lower(crm_name) LIKE "%NOME A PROCURAR%"
   OR lower(verified_name) LIKE "%NOME A PROCURAR%";
```

### Exemplo de auditoria e backup

Antes de executar limpezas manuais em produção, registre as contagens e crie um backup consistente do banco:

| Ação | Exemplo |
|------|---------|
| Backup do banco | `global_directory.db.backup-AAAAMMDD-HHMMSS` |
| Registros com nome legado zerado | conferidos via `SELECT` antes do `UPDATE` |
| Mapeamentos `lid_pn_map` órfãos | removidos pelo script periódico de limpeza |

---

## 7. Script de limpeza periódica

Arquivo: `/opt/baileys-api/scripts/cleanup-global-directory.js`
Implementação: `src/globalDirectoryCleanup.js` (`runDirectoryCleanup` / `readOnlyDryRun`).

O que faz (fase 6 — limpeza-segura), nesta ordem:
1. Remove **apenas** `session_contacts` vencidos (`expires_at IS NOT NULL AND expires_at <= now`).
   `manual` e `crm` (`expires_at = NULL`) **nunca** são removidos por TTL.
2. Limpa `push_name` antigo (> 90 dias) em `identities` definindo `NULL` — **sem deletar a
   linha** e **sem perder o `lid`/`verified_name`**.
3. Remove uma linha de `identities` **somente** quando ela não possui `lid`, nem
   `verified_name`, nem `session_contacts` associados e está inativa há mais de 90 dias.
4. Remove mapeamentos `lid_pn_map` órfãos (sem identidade correspondente). LIDs válidos,
   mesmo antigos, permanecem intactos.

**Modo teste (sem alterar nada):**
```bash
node scripts/cleanup-global-directory.js --dry-run
```
O `--dry-run` abre o banco em modo somente-leitura, copia-o com `VACUUM INTO` para um arquivo
temporário e executa a limpeza na cópia: as contagens exatas de cada etapa são reportadas e o
banco original não recebe nenhuma escrita. Para apontar outro banco (ex.: cópia de teste):
`--db /caminho/global_directory.db`.

**Executar de verdade:**
```bash
node scripts/cleanup-global-directory.js
```

**Cron sugerido (todo dia às 3h):**
```
0 3 * * * /usr/bin/node /opt/baileys-api/scripts/cleanup-global-directory.js
```

---

## 8. Como verificar se um nome está "grudado"

Para qualquer telefone suspeito, compare os três lados:

1. **Agenda local da sessão** (`auth_info_baileys_sessao_a.db` → `session_store.contacts`):
   ```sql
   SELECT * FROM session_store WHERE key='contacts';
   ```
   → Procure se o telefone tem `name` ou `notify`.

2. **Agenda global** (`global_directory.db` → `identities`):
   ```sql
   SELECT * FROM identities WHERE phone_e164 = '5511999999999';
   ```
   → Se `addressbook_name` estiver preenchido mas a agenda local não tiver o nome, é dado legado.

3. **Endpoint `/profile`** (retorna dado da sessão com prioridade correta após a correção):
   ```bash
   curl -H "x-api-key: SUA_API_KEY" "http://127.0.0.1:3000/api/sessao_a/profile/5511999999999"
   ```

---

## 9. Recomendações operacionais

1. **Não exclua o `global_directory.db` inteiro** — ele é usado para cache de LID e nomes. Use o script de limpeza seletivo.
2. **Reinicie sessão por sessão** — ao reconectar, cada sessão sincroniza a agenda atual do aparelho e regrava os dados com TTL.
3. **Monitore o tamanho do banco** — com ~11.300 identidades, o crescimento é lento, mas dados órfãos podem acumular sem o cron de limpeza.
4. **Use o `source_session` para auditoria** — agora você sabe qual sessão gravou cada nome, facilitando rastrear problemas futuros.
5. **Sempre rode `npm run test:contract`** após alterar rotas relacionadas ao diretório global.

---

*Documento gerado em 12/12/2026 após correções da P3-3 (agenda global).*