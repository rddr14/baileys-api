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
    return buttons.map((btn, index) => {
        const btnType = btn.type || 'quick_reply';
        const displayText = btn.text || btn.displayText;
        if (btnType === 'url') {
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: displayText || 'Abrir Link',
                    url: btn.url,
                    merchant_url: btn.url
                })
            };
        } else if (btnType === 'call') {
            return {
                name: 'cta_call',
                buttonParamsJson: JSON.stringify({
                    display_text: displayText || 'Ligar',
                    phone_number: btn.phone || btn.phoneNumber
                })
            };
        } else if (btnType === 'copy') {
            return {
                name: 'cta_copy',
                buttonParamsJson: JSON.stringify({
                    display_text: displayText || 'Copiar Código',
                    id: btn.id || `copy_${index + 1}`,
                    copy_code: btn.code || btn.copyCode || btn.text
                })
            };
        } else {
            return {
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({
                    display_text: displayText || `Opção ${index + 1}`,
                    id: btn.id || `btn_${index + 1}`
                })
            };
        }
    });
}

/**
 * Monta o conteúdo da mensagem interativa (viewOnceMessage + interactiveMessage).
 */
function buildInteractiveMessageContent({ title, body, footer, formattedButtons }) {
    const interactiveMessage = {
        body: { text: body },
        footer: footer ? { text: footer } : undefined,
        header: title ? { title: title, hasMediaAttachment: false } : undefined,
        nativeFlowMessage: {
            buttons: formattedButtons,
            messageParamsJson: ''
        }
    };

    return {
        viewOnceMessage: {
            message: {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
                interactiveMessage: interactiveMessage
            }
        }
    };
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
    generateInteractiveMessage
};
