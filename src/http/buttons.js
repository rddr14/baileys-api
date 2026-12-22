'use strict';

const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');

/**
 * Envia textos/códigos de contingência (Pix e 2FA).
 * Envia os códigos 'copy' em balões isolados para facilitar o "segurar e copiar".
 */
async function sendFallbackTextAndCodes(sock, jid, { title, body, footer, buttons = [], sendMainText = true }) {
    const sentFallbackIds = [];

    if (sendMainText) {
        const parts = [];
        if (title) parts.push(`*${title}*`);
        if (body) parts.push(body);

        // Lista links, telefones ou opções caso não sejam botões de cópia
        const extraLines = [];
        buttons.forEach((btn, idx) => {
            const bType = btn.type || 'quick_reply';
            if (bType === 'url' && btn.url) {
                extraLines.push(`🔗 *${btn.text || 'Link'}:* ${btn.url}`);
            } else if (bType === 'call' && btn.phone) {
                extraLines.push(`📞 *${btn.text || 'Telefone'}:* ${btn.phone}`);
            } else if (bType === 'quick_reply' && buttons.every(b => (b.type || 'quick_reply') !== 'copy')) {
                extraLines.push(`• ${btn.text || `Opção ${idx + 1}`}`);
            }
        });

        if (extraLines.length > 0) parts.push(extraLines.join('\n'));
        if (footer) parts.push(`_${footer}_`);

        const mainRes = await sock.sendMessage(jid, { text: parts.join('\n\n') });
        if (mainRes?.key?.id) sentFallbackIds.push(mainRes.key.id);
    }

    // Dispara cada botão do tipo 'copy' (Pix ou 2FA) isolado em uma mensagem limpa
    const copyButtons = buttons.filter(b => b.type === 'copy' && (b.code || b.text));
    for (const copyBtn of copyButtons) {
        const rawCode = String(copyBtn.code || copyBtn.text).trim();
        await new Promise(r => setTimeout(r, 400));
        const codeRes = await sock.sendMessage(jid, { text: rawCode });
        if (codeRes?.key?.id) sentFallbackIds.push(codeRes.key.id);
    }

    return sentFallbackIds;
}

/**
 * Formata botões no formato oficial moderno do WhatsApp (native flow).
 *
 * Aceita variações de campos das duas camadas:
 * - routes.js:        text, id, code, url, phone
 * - evolutionRoutes:  text | displayText, code | copyCode, phone | phoneNumber
 */
function formatInteractiveButtons(buttons) {
    return (Array.isArray(buttons) ? buttons : []).map((rawBtn, index) => {
        const btn = rawBtn && typeof rawBtn === 'object' ? rawBtn : {};
        const btnType = btn.type || 'quick_reply';
        const displayText = btn.text || btn.displayText;

        if (btnType === 'url' || btnType === 'cta_url') {
            const url = btn.url ? String(btn.url) : '';
            const merchantUrl = btn.merchantUrl || btn.merchant_url || url;
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: String(displayText || 'Abrir Link'),
                    url,
                    merchant_url: String(merchantUrl)
                })
            };
        }

        if (btnType === 'call' || btnType === 'cta_call') {
            const phoneNumber = btn.phone || btn.phoneNumber || btn.phone_number || '';
            return {
                name: 'cta_call',
                buttonParamsJson: JSON.stringify({
                    display_text: String(displayText || 'Ligar'),
                    phone_number: String(phoneNumber)
                })
            };
        }

        if (btnType === 'copy' || btnType === 'cta_copy') {
            const copyCode = btn.code || btn.copyCode || btn.copy_code || displayText || '';
            return {
                name: 'cta_copy',
                buttonParamsJson: JSON.stringify({
                    display_text: String(displayText || 'Copiar Código'),
                    id: String(btn.id || `copy_${index + 1}`),
                    copy_code: String(copyCode)
                })
            };
        }

        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
                display_text: String(displayText || `Opção ${index + 1}`),
                id: String(btn.id || `btn_${index + 1}`)
            })
        };
    });
}

/**
 * Monta o conteúdo da mensagem interativa (`messageContextInfo` + `interactiveMessage` na raiz)
 * compatível com WhatsApp Web, Desktop e mobile sem wrapper `viewOnceMessage`.
 */
function buildInteractiveMessageContent({ title, body, footer, formattedButtons }) {
    const interactiveMessage = {
        body: { text: body != null ? String(body) : '' },
        footer: footer ? { text: String(footer) } : undefined,
        header: title ? { title: String(title), hasMediaAttachment: false } : undefined,
        nativeFlowMessage: {
            buttons: Array.isArray(formattedButtons) ? formattedButtons : [],
            messageParamsJson: '',
            messageVersion: 1
        }
    };

    return {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2
        },
        interactiveMessage
    };
}

/**
 * Monta o array `additionalNodes` exigido por `sock.relayMessage(...)` para
 * renderizar `nativeFlowMessage` no WhatsApp Web, Desktop, Android e iOS.
 */
function buildInteractiveAdditionalNodes(_jid) {
    return [
        {
            tag: 'biz',
            attrs: {},
            content: [
                {
                    tag: 'interactive',
                    attrs: { type: 'native_flow', v: '1' },
                    content: [
                        {
                            tag: 'native_flow',
                            attrs: { v: '9', name: 'mixed' }
                        }
                    ]
                }
            ]
        }
    ];
}

/**
 * Gera a mensagem WA a partir do conteúdo interativo.
 */
function generateInteractiveMessage(jid, content, userJid) {
    return generateWAMessageFromContent(
        jid,
        content,
        { userJid }
    );
}

module.exports = {
    sendFallbackTextAndCodes,
    formatInteractiveButtons,
    buildInteractiveMessageContent,
    buildInteractiveAdditionalNodes,
    generateInteractiveMessage
};
