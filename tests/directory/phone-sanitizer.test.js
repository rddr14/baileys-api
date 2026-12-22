'use strict';

/**
 * Testes temáticos da Fase 1 — phone-sanitizer.
 *
 * Cobrem canonicalização de telefone (`br_ddd_last8`), sanitização de nomes,
 * detecção de auto-contaminação e a descoberta do arquivo pelo `npm test`.
 * Módulos puros: nada toca no `global_directory.db` real.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    canonicalizePhoneE164,
    extractBrDddLast8,
    isBrazilianPhone
} = require('../../src/directoryPhone');
const {
    sanitizeContactName,
    isSelfContamination
} = require('../../src/directorySanitizer');

test('canonicalizePhoneE164 aceita JIDs, espaços, pontuação e prefixo +', () => {
    assert.equal(canonicalizePhoneE164('+55 61 99999-8888'), '5561999998888');
    assert.equal(canonicalizePhoneE164('(61) 99999-8888'), '61999998888');
    assert.equal(canonicalizePhoneE164('5561999998888@s.whatsapp.net'), '5561999998888');
    assert.equal(canonicalizePhoneE164('5561999998888:12@s.whatsapp.net'), '5561999998888');
    assert.equal(canonicalizePhoneE164('5561999998888@c.us'), '5561999998888');
    assert.equal(canonicalizePhoneE164('  +55.61.99999.8888  '), '5561999998888');
    assert.equal(canonicalizePhoneE164(5561999998888), '5561999998888');
});

test('canonicalizePhoneE164 descarta JIDs que não são telefone e lixo', () => {
    assert.equal(canonicalizePhoneE164(null), null);
    assert.equal(canonicalizePhoneE164(undefined), null);
    assert.equal(canonicalizePhoneE164(''), null);
    assert.equal(canonicalizePhoneE164('   '), null);
    assert.equal(canonicalizePhoneE164('123'), null);
    assert.equal(canonicalizePhoneE164('abcdefgh'), null);
    assert.equal(canonicalizePhoneE164('12345@lid'), null);
    assert.equal(canonicalizePhoneE164('120363000000000000@g.us'), null);
    assert.equal(canonicalizePhoneE164('5561999998888@newsletter'), null);
    assert.equal(canonicalizePhoneE164('status@broadcast'), null);
});

test('extractBrDddLast8 diferencia 12 vs 13 dígitos sem colisão de formato', () => {
    const fixed = extractBrDddLast8('556133334444'); // 55 + 61 + 8 dígitos
    const mobile = extractBrDddLast8('5561999998888'); // 55 + 61 + 9 dígitos
    assert.equal(fixed, '6133334444');
    assert.equal(mobile, '6199998888');
    assert.equal(fixed.length, 10);

    // Mesmo sufixo de 8 dígitos deve gerar a MESMA chave (8 ou 9 dígitos).
    assert.equal(
        extractBrDddLast8('556199998888'),
        extractBrDddLast8('5561999998888')
    );
    assert.equal(extractBrDddLast8('+55 (61) 99999-8888'), '6199998888');
});

test('br_ddd_last8 não colide entre DDDs 61 e 11 com o mesmo final', () => {
    const key61 = extractBrDddLast8('5561999998888');
    const key11 = extractBrDddLast8('5511999998888');
    assert.equal(key61, '6199998888');
    assert.equal(key11, '1199998888');
    assert.notEqual(key61, key11);
});

test('extractBrDddLast8 rejeita números não brasileiros e inválidos', () => {
    assert.equal(extractBrDddLast8('14155552671'), null); // EUA
    assert.equal(extractBrDddLast8('55119999'), null); // curto demais
    assert.equal(extractBrDddLast8(null), null);
    assert.equal(extractBrDddLast8(''), null);
    assert.equal(isBrazilianPhone('5561999998888'), true);
    assert.equal(isBrazilianPhone('556133334444'), true);
    assert.equal(isBrazilianPhone('14155552671'), false);
    assert.equal(isBrazilianPhone('nope'), false);
});

test('sanitizeContactName aceita nomes reais e apara espaços', () => {
    assert.equal(sanitizeContactName('  MariaBeta  '), 'MariaBeta');
    assert.equal(sanitizeContactName('João D\'Ávila'), 'João D\'Ávila');
    assert.equal(sanitizeContactName('A1'), 'A1');
    assert.equal(sanitizeContactName('Loja Ômega'), 'Loja Ômega');
});

test('sanitizeContactName rejeita vazio, espaços, pontuação e emojis isolados', () => {
    assert.equal(sanitizeContactName(''), null);
    assert.equal(sanitizeContactName('   '), null);
    assert.equal(sanitizeContactName('.'), null);
    assert.equal(sanitizeContactName('-'), null);
    assert.equal(sanitizeContactName('~'), null);
    assert.equal(sanitizeContactName('😀'), null);
    assert.equal(sanitizeContactName('😀 😀'), null);
    assert.equal(sanitizeContactName('a'), null); // menos de 2 alfanuméricos
    assert.equal(sanitizeContactName(null), null);
    assert.equal(sanitizeContactName(undefined), null);
    assert.equal(sanitizeContactName(12345), null);
});

test('sanitizeContactName rejeita telefone-como-nome', () => {
    assert.equal(sanitizeContactName('+55 61 99999-8888'), null);
    assert.equal(sanitizeContactName('5561999998888'), null);
    assert.equal(sanitizeContactName('61 99999-8888'), null);
    assert.equal(sanitizeContactName('999998888'), null);
});

test('sanitizeContactName rejeita placeholders conhecidos', () => {
    for (const placeholder of [
        'Desconhecido',
        'desconhecido',
        'Unknown',
        'WhatsApp',
        'Você',
        'voce',
        'Eu',
        'Sem Nome'
    ]) {
        assert.equal(sanitizeContactName(placeholder), null, placeholder);
    }
});

test('isSelfContamination bloqueia nome da própria sessão em número de terceiro', () => {
    const own = {
        sessionOwnPhone: '5561999990000',
        sessionOwnName: 'JoseAlpha'
    };
    assert.equal(
        isSelfContamination({ targetPhone: '5561988887777', candidateName: 'JoseAlpha', ...own }),
        true
    );
    // Case e acentuação não escapam do bloqueio.
    assert.equal(
        isSelfContamination({ targetPhone: '5561988887777', candidateName: '  jOSEALPHA ', ...own }),
        true
    );
    assert.equal(
        isSelfContamination({
            targetPhone: '5561988887777@s.whatsapp.net',
            candidateName: 'JoseAlpha',
            sessionOwnPhone: '+55 61 99999-0000',
            sessionOwnName: 'joséalpha'
        }),
        true
    );
});

test('isSelfContamination permite nome próprio no número da sessão e nomes de terceiros', () => {
    const own = {
        sessionOwnPhone: '5561999990000',
        sessionOwnName: 'JoseAlpha'
    };
    // Não é contaminação quando o alvo é a própria sessão.
    assert.equal(
        isSelfContamination({ targetPhone: '5561999990000', candidateName: 'JoseAlpha', ...own }),
        false
    );
    // Não é contaminação quando o nome é de terceiro.
    assert.equal(
        isSelfContamination({ targetPhone: '5561988887777', candidateName: 'MariaBeta', ...own }),
        false
    );
    // Dados ausentes nunca bloqueiam.
    assert.equal(
        isSelfContamination({ targetPhone: '5561988887777', candidateName: '', ...own }),
        false
    );
    assert.equal(
        isSelfContamination({ targetPhone: '5561988887777', candidateName: 'JoseAlpha' }),
        false
    );
});

test('package.json: npm test descobre tests/directory/*.test.js', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.match(pkg.scripts.test, /tests\/directory\/\*\.test\.js/);
    assert.ok(fs.existsSync(path.join(__dirname, 'phone-sanitizer.test.js')));
});
