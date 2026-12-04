const WhatsAppMessage = require('../../models/WhatsAppMessage');

const MAX_DEPTH = 3;
const MAX_CHARS = 600;

/**
 * For WhatsApp replies, the messages they reply to: up to MAX_DEPTH levels
 * (a reply to a reply to …), nearest first. A third of group messages are
 * replies and most are short ("approved", "mat karo"), so ingestion and
 * routing see the original message instead of an id they cannot look up.
 * Returns record id -> [quoted messages].
 */
async function replyChains(messages) {
  const byMessageId = new Map();
  let wanted = [...new Set(messages.map((message) => message.quotedMessageId).filter(Boolean))];
  for (let depth = 0; depth < MAX_DEPTH && wanted.length; depth++) {
    const { integrationId, chatJid } = messages[0];
    const found = await WhatsAppMessage.find({ integrationId, chatJid, messageId: { $in: wanted } })
      .select('messageId quotedMessageId content messageType senderName senderPhoneNumber fromMe sentAt routing')
      .lean();
    for (const message of found) byMessageId.set(message.messageId, message);
    wanted = [...new Set(found.map((message) => message.quotedMessageId).filter((id) => id && !byMessageId.has(id)))];
  }

  const chains = new Map();
  for (const message of messages) {
    const chain = [];
    let next = message.quotedMessageId && byMessageId.get(message.quotedMessageId);
    while (next && chain.length < MAX_DEPTH) {
      chain.push(next);
      next = next.quotedMessageId && byMessageId.get(next.quotedMessageId);
    }
    if (chain.length) chains.set(String(message._id), chain);
  }
  return chains;
}

function replyText(quoted, ownerName, mapText) {
  const sender = quoted.fromMe ? ownerName || 'the account owner' : quoted.senderName || quoted.senderPhoneNumber || 'Unknown sender';
  const text = quoted.content?.trim() ? mapText(quoted.content.slice(0, MAX_CHARS)) : `[${quoted.messageType || 'attachment'} with no caption]`;
  return `${sender} (${quoted.sentAt.toISOString()}): ${text}`;
}

/** "Replying to …" lines for one message, or '' when it is not a reply. */
function formatReplyChain(chain, ownerName, indent = '', mapText = (text) => text) {
  if (!chain?.length) return '';
  return chain.map((quoted, index) => `\n${indent}- ${index === 0 ? 'Replying to' : 'which replied to'}: ${replyText(quoted, ownerName, mapText)}`).join('');
}

module.exports = { replyChains, formatReplyChain };
