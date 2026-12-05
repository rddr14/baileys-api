const globalDirectory = require('./globalDirectory');

const {
    connectToWhatsApp, getSocket, getStatus, getQrCode, getStore, getSavedSessionIds, getAllSessions
} = require('./whatsapp/connection');
const { logout, resetSession, deleteSession } = require('./whatsapp/lifecycle');
const {
    findMessageById, resolveStatusJidList, sendTextStatus, sendMediaStatus, deleteStatus,
    listStatuses, readStatus, reactStatus
} = require('./whatsapp/statusOperations');
const {
    updateProfileStatus, fetchProfileStatus, getStatusPrivacy, updateStatusPrivacy
} = require('./whatsapp/profileStatus');
const { waitForDeliveryAck } = require('./whatsapp/deliveryAck');
const {
    getWebhooks, getWebhook, setWebhook, deleteWebhook, getOnlineStatus, setOnlineStatus,
    getButtonSettings, setButtonSettings, getWebhookSecret
} = require('./whatsapp/persistence');
const {
    resyncSessionContacts, updateContact, findGlobalPushName, resolveParticipantIdentity, saveContactToWhatsApp
} = require('./whatsapp/contacts');
const { findChatMessagesByPhone, getMessageMetadata, downloadMedia, fetchChatHistory } = require('./whatsapp/messages');

module.exports = {
    connectToWhatsApp, getSocket, getStatus, getQrCode, getStore, findMessageById, logout, resetSession,
    deleteSession,
    downloadMedia, findChatMessagesByPhone, getMessageMetadata, getAllSessions, getSavedSessionIds,
    getWebhooks, getWebhook, getWebhookSecret, setWebhook, deleteWebhook, getOnlineStatus, setOnlineStatus,
    getButtonSettings, setButtonSettings, waitForDeliveryAck, resyncSessionContacts, updateContact,
    findGlobalPushName, resolveParticipantIdentity, fetchChatHistory, saveContactToWhatsApp,
    resolveStatusJidList, sendTextStatus, sendMediaStatus, deleteStatus, listStatuses, readStatus,
    reactStatus, updateProfileStatus, fetchProfileStatus, getStatusPrivacy, updateStatusPrivacy, globalDirectory
};
