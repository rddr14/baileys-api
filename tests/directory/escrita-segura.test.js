'use strict';

/**
 * Testes temáticos da Fase 3 — escrita-segura.
 *
 * Isolamento TOTAL: `src/globalDirectory.js` é carregado com
 * `better-sqlite3` interceptado (require.cache) para abrir `:memory:` e o
 * repositório novo é exercitado sobre bancos em memória/tmpdir descartáveis.
 * Nenhum acesso ao `global_directory.db` real.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

// Regra crítica de segurança: intercepta o driver ANTES de carregar o diretório.
const BetterSqlite3 = require('better-sqlite3');
const sqliteEntry = require.resolve('better-sqlite3');

function InMemoryDatabase() {
    return new BetterSqlite3(':memory:');
}
InMemoryDatabase.prototype = BetterSqlite3.prototype;

require.cache[sqliteEntry] = {
    id: sqliteEntry,
    filename: sqliteEntry,
    loaded: true,
    exports: InMemoryDatabase
};

const globalDirectory = require('../../src/globalDirectory');
const { applySchema } = require('../../src/globalDirectorySchema');
const sessionRepo = require('../../src/globalDirectorySessionRepo');
const { db } = globalDirectory;

// Helpers -------------------------------------------------------------

function resetDb() {
    for (const table of ['session_contacts', 'lid_pn_map', 'identities']) {
        db.prepare(`DELETE FROM ${table}`).run();
    }
}

function sessionRow(sessionId, phone) {
    return db
        .prepare(`SELECT * FROM session_contacts WHERE session_id = ? AND phone_e164 = ?`)
        .get(sessionId, phone) || null;
}

function identityRow(phone) {
    return db.prepare(`SELECT * FROM identities WHERE phone_e164 = ?`).get(phone) || null;
}

test.beforeEach(() => resetDb());
test.after(() => globalDirectory.closeGlobalDirectory());

// ---------------------------------------------------------------------
// 1. Isolamento entre sessões session_alpha e session_beta.
// ---------------------------------------------------------------------
test('F3 isolamento: nome gravado por session_alpha não vaza para session_beta', () => {
    const phone = '5561999998888';
    globalDirectory.upsertIdentity({
        phone,
        addressbookName: 'Alpha Exemplo',
        pushName: 'Alpha',
        sourceSession: 'session_alpha',
        sourceType: 'agenda'
    });
    globalDirectory.upsertIdentity({
        phone,
        addressbookName: 'Alpha Beta',
        sourceSession: 'session_beta',
        sourceType: 'manual'
    });

    assert.equal(sessionRow('session_alpha', phone).addressbook_name, 'Alpha Exemplo');
    assert.equal(sessionRow('session_beta', phone).addressbook_name, 'Alpha Beta');
    // `identities` guarda apenas fatos globais (pushName), nunca nomes privados.
    const identity = identityRow(phone);
    assert.equal(identity.push_name, 'Alpha');
    assert.equal(identity.addressbook_name, null);
    assert.equal(identity.crm_name, null);
    // Nenhuma sessão sobrescreveu o nome da outra na hierarquia.
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`).get().cnt, 2);
});

test('F3 isolamento: atualizar agenda de uma sessão não toca a outra', () => {
    const phone = '5511988887777';
    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Nome Alpha', sourceType: 'agenda' });
    globalDirectory.upsertSessionContact('session_beta', phone, { addressbookName: 'Nome Beta', sourceType: 'agenda' });

    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Nome Alpha Novo', sourceType: 'manual' });
    assert.equal(sessionRow('session_alpha', phone).addressbook_name, 'Nome Alpha Novo');
    assert.equal(sessionRow('session_alpha', phone).source_type, 'manual');
    assert.equal(sessionRow('session_beta', phone).addressbook_name, 'Nome Beta');
    assert.equal(sessionRow('session_beta', phone).source_type, 'agenda');
});

// ---------------------------------------------------------------------
// 2. Hierarquia manual > crm > agenda > vcard.
// ---------------------------------------------------------------------
test('F3 hierarquia: vcard nunca sobrescreve agenda, crm ou manual', () => {
    resetDb();
    const phone = '5561977776666';
    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Da Agenda', sourceType: 'agenda' });
    let result = globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Do VCard', sourceType: 'vcard' });
    assert.equal(result.written, false);
    assert.equal(sessionRow('session_alpha', phone).addressbook_name, 'Da Agenda');
    assert.equal(sessionRow('session_alpha', phone).source_type, 'agenda');

    globalDirectory.upsertSessionContact('session_alpha', phone, { crmName: 'Do CRM', sourceType: 'crm' });
    result = globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'VCard Tardio', sourceType: 'vcard' });
    assert.equal(result.written, false);
    assert.equal(sessionRow('session_alpha', phone).source_type, 'crm');

    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Manual Final', sourceType: 'manual' });
    result = globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'VCard Final', sourceType: 'vcard' });
    assert.equal(result.written, false);
    const row = sessionRow('session_alpha', phone);
    assert.equal(row.source_type, 'manual');
    assert.equal(row.addressbook_name, 'Manual Final');
});

test('F3 hierarquia: agenda não sobrescreve crm/manual; crm não sobrescreve manual', () => {
    const phone = '5561966665555';
    globalDirectory.upsertSessionContact('session_beta', phone, { crmName: 'CRM Original', sourceType: 'crm' });
    let result = globalDirectory.upsertSessionContact('session_beta', phone, { addressbookName: 'Agenda Tardia', sourceType: 'agenda' });
    assert.equal(result.written, false);
    assert.equal(sessionRow('session_beta', phone).source_type, 'crm');

    globalDirectory.upsertSessionContact('session_beta', phone, { addressbookName: 'Manual Vence', sourceType: 'manual' });
    result = globalDirectory.upsertSessionContact('session_beta', phone, { crmName: 'CRM Tardio', sourceType: 'crm' });
    assert.equal(result.written, false);
    assert.equal(sessionRow('session_beta', phone).addressbook_name, 'Manual Vence');
    assert.equal(sessionRow('session_beta', phone).source_type, 'manual');
});

test('F3 hierarquia: vcard cria registro e depois agenda promove a fonte', () => {
    const phone = '5511955554444';
    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'VCard Base', sourceType: 'vcard' });
    const vcardRow = sessionRow('session_alpha', phone);
    assert.equal(vcardRow.source_type, 'vcard');
    assert.ok(vcardRow.expires_at > Date.now(), 'vcard tem TTL');

    const result = globalDirectory.upsertSessionContact('session_alpha', phone, {
        addressbookName: 'Agenda Superior',
        sourceType: 'agenda'
    });
    assert.equal(result.written, true);
    assert.equal(sessionRow('session_alpha', phone).source_type, 'agenda');
    assert.equal(sessionRow('session_alpha', phone).addressbook_name, 'Agenda Superior');
});

// ---------------------------------------------------------------------
// 3. Rejeição de nomes sujos na escrita.
// ---------------------------------------------------------------------
test('F3 higiene: nomes sujos/placeholders/telefone não são gravados', () => {
    const phone = '5561944443333';
    for (const dirty of ['', '   ', '.', '-', '~', '😀', 'Desconhecido', 'Unknown', 'WhatsApp', 'Você', 'Eu', '1', '+55 61 99999-8888']) {
        const result = globalDirectory.upsertSessionContact('session_alpha', phone, {
            addressbookName: dirty,
            sourceType: 'manual'
        });
        assert.equal(result.written, false, `nome sujo aceito: ${JSON.stringify(dirty)}`);
    }
    assert.equal(sessionRow('session_alpha', phone), null);

    const viaLegacy = globalDirectory.upsertIdentity({
        phone,
        addressbookName: 'Desconhecido',
        pushName: '-',
        sourceSession: 'session_alpha',
        sourceType: 'agenda'
    });
    assert.equal(viaLegacy, phone);
    assert.equal(sessionRow('session_alpha', phone), null, 'nada de nome privado inválido');
    assert.equal(identityRow(phone).push_name, null, 'nada de push_name inválido');
});

test('F3 higiene: telefone formatado é canonicalizado antes da escrita', () => {
    const result = globalDirectory.upsertIdentity({
        phone: '+55 (61) 9 3333-2222',
        lid: '196133332222@lid',
        addressbookName: 'Fulana Canonica',
        sourceSession: 'session_alpha',
        sourceType: 'agenda'
    });
    assert.equal(result, '5561933332222');
    assert.ok(identityRow('5561933332222'));
    assert.equal(sessionRow('session_alpha', '5561933332222').addressbook_name, 'Fulana Canonica');
});

// ---------------------------------------------------------------------
// 4. Reconciliação por UUID syncBatchId.
// ---------------------------------------------------------------------
test('F3 reconciliação: remove agenda fora do lote preservando manual e crm', () => {
    const keptPhone = '5561911110000';
    const removedPhone = '5561922220000';
    const manualPhone = '5561933330000';
    const crmPhone = '5561944440000';
    const otherSessionPhone = '5561955550000';

    const batch = randomUUID();
    globalDirectory.upsertSessionContact('session_alpha', keptPhone, {
        addressbookName: 'Presente no Celular', sourceType: 'agenda', syncBatchId: batch
    });
    globalDirectory.upsertSessionContact('session_alpha', manualPhone, { addressbookName: 'Manual Fixo', sourceType: 'manual' });
    globalDirectory.upsertSessionContact('session_alpha', crmPhone, { crmName: 'CRM Fixo', sourceType: 'crm' });
    // Contato antigo de agenda (fora do lote) — deve ser removido.
    globalDirectory.recordLidMapping('1999998880990@lid', removedPhone);
    db.prepare(
        `INSERT INTO session_contacts (session_id, phone_e164, addressbook_name, source_type, sync_batch_id, updated_at, expires_at)
         VALUES ('session_alpha', ?, 'Apagado do Celular', 'agenda', ?, ?, NULL)`
    ).run(removedPhone, randomUUID(), Date.now());
    globalDirectory.recordLidMapping('1999998880991@lid', otherSessionPhone);
    // Agenda de OUTRA sessão não pode ser tocada.
    globalDirectory.upsertSessionContact('session_beta', otherSessionPhone, {
        addressbookName: 'Agenda Beta', sourceType: 'agenda', syncBatchId: randomUUID()
    });

    const result = globalDirectory.reconcileSessionAgenda('session_alpha', batch);
    assert.equal(result.reconciled, 1);
    assert.ok(sessionRow('session_alpha', keptPhone), 'contato do lote permanece');
    assert.equal(sessionRow('session_alpha', removedPhone), null, 'agenda fora do lote removida');
    assert.equal(sessionRow('session_alpha', manualPhone).source_type, 'manual');
    assert.equal(sessionRow('session_alpha', crmPhone).source_type, 'crm');
    assert.ok(sessionRow('session_beta', otherSessionPhone), 'outra sessão intacta');
});

test('F3 reconciliação: lote vazio, UUID inválido ou nulo não apaga nada', () => {
    const phone = '5561910101010';
    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Agenda Antiga', sourceType: 'agenda' });

    assert.deepEqual(globalDirectory.reconcileSessionAgenda('session_alpha', ''), { reconciled: 0, skipped: 'invalid_batch' });
    assert.deepEqual(globalDirectory.reconcileSessionAgenda('session_alpha', null), { reconciled: 0, skipped: 'invalid_batch' });
    assert.deepEqual(globalDirectory.reconcileSessionAgenda('session_alpha', randomUUID()), { reconciled: 0, skipped: 'empty_batch' });
    assert.ok(sessionRow('session_alpha', phone), 'agenda preservada sem lote válido');
});

test('F3 reconciliação: refresh do mesmo lote mantém contato sem duplicar', () => {
    const phone = '5561920202020';
    const batch = randomUUID();
    for (let i = 0; i < 3; i++) {
        globalDirectory.upsertSessionContact('session_alpha', phone, {
            addressbookName: `Agenda ${i}`, sourceType: 'agenda', syncBatchId: batch
        });
    }
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`).get().cnt, 1);
    // Agenda não rebaixa agenda: a primeira gravação do lote prevalece.
    assert.equal(sessionRow('session_alpha', phone).addressbook_name, 'Agenda 0');
    assert.equal(sessionRow('session_alpha', phone).sync_batch_id, batch);
    assert.equal(globalDirectory.reconcileSessionAgenda('session_alpha', batch).reconciled, 0);
    assert.ok(sessionRow('session_alpha', phone));
});

// ---------------------------------------------------------------------
// 5. Precedência br_ddd_last8 no lid_pn_map (DDD 61 vs DDD 11).
// ---------------------------------------------------------------------
test('F3 lid_pn_map: DDD 61 e DDD 11 com mesmo final não colidem', () => {
    const ddd61 = '5561999998888';
    const ddd11 = '5511999998888';
    globalDirectory.recordLidMapping('196199999888@lid', ddd61);
    globalDirectory.recordLidMapping('191199999888@lid', ddd11);

    const rows = db.prepare(`SELECT lid, phone_e164, br_ddd_last8 FROM lid_pn_map ORDER BY phone_e164`).all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].br_ddd_last8, '1199998888');
    assert.equal(rows[1].br_ddd_last8, '6199998888');

    // Fuzzy por chave BR estável: cada DDD resolve o seu próprio LID.
    assert.equal(globalDirectory.resolveLidFromPhone(ddd61), '196199999888@lid');
    assert.equal(globalDirectory.resolveLidFromPhone(ddd11), '191199999888@lid');
    // Telefone BR ainda sem mapeamento exato não herda o LID de outro DDD.
    assert.equal(globalDirectory.resolveLidFromPhone('5561888889999'), null);
    assert.equal(globalDirectory.resolveLidFromPhone('+55 61 99999-8888'), '196199999888@lid');
});

test('F3 lid_pn_map: recordLidMapping é idempotente e repassa br_ddd_last8', () => {
    const phone = '5561999998888';
    assert.equal(globalDirectory.recordLidMapping('196199999888@lid', phone), true);
    assert.equal(globalDirectory.recordLidMapping('196199999888@lid', phone), true);
    const rows = db.prepare(`SELECT * FROM lid_pn_map`).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].br_ddd_last8, '6199998888');
    assert.equal(rows[0].phone_last8, '99998888');
    // Identity criada com fato global apenas (sem nomes) e LID vinculado.
    const identity = identityRow(phone);
    assert.equal(identity.lid, '196199999888@lid');
    assert.equal(identity.addressbook_name, null);
});

// ---------------------------------------------------------------------
// 6. syncCrm: source_type crm, sem expiração, imune a agenda/vcard.
// ---------------------------------------------------------------------
test('F3 syncCrm: grava crm sem expiração e agenda/vcard não sobrescrevem', () => {
    const phone = '5561988882222';
    const synced = globalDirectory.bulkSyncCrm(
        [{ phone, crmName: 'Cliente CRM', crmContext: { plano: 'ouro' } }],
        { sessionId: 'session_alpha' }
    );
    assert.equal(synced, 1);

    const row = sessionRow('session_alpha', phone);
    assert.equal(row.source_type, 'crm');
    assert.equal(row.crm_name, 'Cliente CRM');
    assert.equal(row.expires_at, null);
    assert.deepEqual(JSON.parse(row.crm_context), { plano: 'ouro' });

    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'Agenda Nova', sourceType: 'agenda' });
    globalDirectory.upsertSessionContact('session_alpha', phone, { addressbookName: 'VCard Novo', sourceType: 'vcard' });
    assert.equal(sessionRow('session_alpha', phone).source_type, 'crm');
    assert.equal(sessionRow('session_alpha', phone).expires_at, null);
    // Lote CRM fica restrito à sessão pedida.
    assert.equal(sessionRow('session_beta', phone), null);
});

test('F3 syncCrm: lote sem sessão mantém crm_name legado em identities', () => {
    const phone = '5561977771111';
    assert.equal(globalDirectory.bulkSyncCrm([{ phone, crmName: 'Global CRM' }]), 1);
    assert.equal(identityRow(phone).crm_name, 'Global CRM');
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM session_contacts`).get().cnt, 0);
    assert.equal(globalDirectory.bulkSyncCrm([]), 0);
});

// ---------------------------------------------------------------------
// 7. Repositório atômico sobre banco isolado.
// ---------------------------------------------------------------------
test('F3 repo: upsertSessionContact em banco tmpdir isolado respeita hierarquia', () => {
    const mem = new BetterSqlite3(':memory:');
    applySchema(mem);
    const phone = '5511911112222';
    const batch = randomUUID();
    const res = sessionRepo.upsertSessionContact(mem, 'session_beta', phone, {
        addressbookName: 'Agenda Beta', sourceType: 'agenda', syncBatchId: batch
    }, 1700000000000);
    assert.equal(res.written, true);
    const row = mem.prepare(`SELECT * FROM session_contacts`).get();
    assert.equal(row.sync_batch_id, batch);
    assert.equal(row.expires_at, 1700000000000 + (30 * 86400 * 1000));

    const vcard = sessionRepo.upsertSessionContact(mem, 'session_beta', phone, { addressbookName: 'VCard', sourceType: 'vcard' });
    assert.equal(vcard.written, false);
    assert.equal(sessionRepo.reconcileSessionAgenda(mem, 'session_beta', batch).reconciled, 0);
    assert.ok(sessionRepo.getSessionContact(mem, 'session_beta', phone, 1700000000001));
    mem.close();
});
