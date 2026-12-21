const Sentry = require('@sentry/node');
const crypto = require('crypto');
const Integration = require('../models/Integration');
const WhatsAppChat = require('../models/WhatsAppChat');
const WhatsAppMessage = require('../models/WhatsAppMessage');
const { connectIntegration, disconnectIntegration, subscribe } = require('../services/whatsapp/connectionManager');
const { resolveImapServer, inspectMailbox } = require('../services/emailIngest/imap');
const { encryptJson, decryptJson, hashToken } = require('../utils/crypto');
const env = require('../config/env');
const { serviceAccountEmail } = require('../services/google/workspace.service');
const { ApiError } = require('../utils/ApiError');
const { asyncHandler } = require('../utils/asyncHandler');

function cheerioWebhookUrl(req, token) {
  // Behind Nginx the request itself is plain HTTP, so PUBLIC_API_URL should be set in production.
  const base = env.publicApiUrl || `${req.get('x-forwarded-proto') || req.protocol}://${req.get('host')}/api`;
  return `${base}/webhooks/cheerio/${token}`;
}

function cheerioDetails(req, integration) {
  if (integration.type !== 'cheerio' || !integration.credsEncrypted) return {};
  return {
    name: integration.cheerio?.name || 'Cheerio',
    webhookUrl: cheerioWebhookUrl(req, decryptJson(integration.credsEncrypted).webhookToken),
    lastEventAt: integration.cheerio?.lastEventAt || null,
  };
}

const listIntegrations = asyncHandler(async (req, res) => {
  const integrations = await Integration.find({ userId: req.user.id });
  res.json({
    integrations: integrations.map((i) => ({
      id: i._id,
      type: i.type,
      status: i.status,
      phoneNumber: i.phoneNumber,
      emailAddress: i.emailAddress,
      ...cheerioDetails(req, i),
      lastConnectedAt: i.lastConnectedAt,
      lastSyncedAt: i.email?.lastSyncedAt || null,
      lastError: i.lastError,
      authKeyStats: {
        keyCount: i.authKeyStats?.keyCount || 0,
        encryptedBytes: i.authKeyStats?.encryptedBytes || 0,
        categories: i.authKeyStats?.categories || {},
        updatedAt: i.authKeyStats?.updatedAt || null,
      },
    })),
  });
});

// One WhatsApp account per user — disconnect first to switch numbers.
const connectWhatsapp = asyncHandler(async (req, res) => {
  const existing = await Integration.findOne({ userId: req.user.id, type: 'whatsapp' });
  if (existing) throw new ApiError(409, 'You already have a WhatsApp account connected. Disconnect it first to connect another.');

  const integration = await Integration.create({ userId: req.user.id, type: 'whatsapp', status: 'pending' });

  connectIntegration(integration._id).catch((err) => {
    Sentry.captureException(err, { tags: { pipeline: 'whatsapp_connect' } });
  });

  Sentry.logger.info('WhatsApp connect initiated', { integrationId: String(integration._id), userId: req.user.id });
  res.status(201).json({ integration: { id: integration._id, status: integration.status } });
});

// SSE stream of connection lifecycle events (qr / connected / disconnected) for one integration.
const streamStatus = asyncHandler(async (req, res) => {
  const integration = await Integration.findOne({ _id: req.params.id, userId: req.user.id });
  if (!integration) throw new ApiError(404, 'Integration not found.');

  // Flush an SSE comment immediately. Without an initial response body, a
  // reverse proxy/browser can wait for the first QR event before exposing the
  // stream, leaving the integration UI stuck on “Generating QR code…”.
  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': connected\n\n');

  const sendEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // If it's already connected by the time the client subscribes, say so immediately.
  if (integration.status === 'connected') {
    sendEvent('connected', { phoneNumber: integration.phoneNumber });
  }

  const unsubscribe = subscribe(integration._id, (event) => sendEvent(event.type, event));

  req.on('close', () => {
    unsubscribe();
    res.end();
  });
});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MAILBOXES_PER_USER = 5;

// A user can connect up to MAX_MAILBOXES_PER_USER mailboxes. Credentials are verified
// with a real IMAP sign-in before anything is stored, then kept encrypted at rest.
const connectEmail = asyncHandler(async (req, res) => {
  const emailAddress = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!EMAIL_PATTERN.test(emailAddress)) throw new ApiError(400, 'Enter a valid email address.');
  if (!password) throw new ApiError(400, 'Enter the mailbox password or app password.');

  const existing = await Integration.findOne({ userId: req.user.id, type: 'email', emailAddress });
  if (existing) throw new ApiError(409, 'This mailbox is already connected.');
  const mailboxCount = await Integration.countDocuments({ userId: req.user.id, type: 'email' });
  if (mailboxCount >= MAX_MAILBOXES_PER_USER) {
    throw new ApiError(409, `You can connect up to ${MAX_MAILBOXES_PER_USER} mailboxes. Disconnect one to add another.`);
  }

  const server = await resolveImapServer(emailAddress, { host: req.body.host, port: req.body.port, secure: req.body.secure });
  // Some providers sign in with a username that isn't the address.
  const credentials = { user: String(req.body.username || '').trim() || emailAddress, pass: password };
  const folders = await inspectMailbox(server, credentials);

  const integration = await Integration.create({
    userId: req.user.id,
    type: 'email',
    status: 'connected',
    emailAddress,
    credsEncrypted: encryptJson(credentials),
    email: { ...server, folders },
    lastConnectedAt: new Date(),
  });

  Sentry.logger.info('Email integration connected', { integrationId: String(integration._id), host: server.host, folders: folders.map((folder) => folder.path) });
  res.status(201).json({ integration: { id: integration._id, type: 'email', status: integration.status, emailAddress } });
});

const MAX_CHEERIO_CONNECTIONS_PER_USER = 5;

// A Cheerio connection is just a secret webhook URL: the customer adds a
// "send webhook" step to their Cheerio workflows that posts to it.
const connectCheerio = asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80) || 'Cheerio';
  const count = await Integration.countDocuments({ userId: req.user.id, type: 'cheerio' });
  if (count >= MAX_CHEERIO_CONNECTIONS_PER_USER) {
    throw new ApiError(409, `You can create up to ${MAX_CHEERIO_CONNECTIONS_PER_USER} Cheerio connections. Remove one to add another.`);
  }

  const webhookToken = crypto.randomBytes(24).toString('base64url');
  const integration = await Integration.create({
    userId: req.user.id,
    type: 'cheerio',
    status: 'connected',
    credsEncrypted: encryptJson({ webhookToken }),
    cheerio: { name, webhookTokenHash: hashToken(webhookToken) },
    lastConnectedAt: new Date(),
  });

  Sentry.logger.info('Cheerio integration created', { integrationId: String(integration._id), userId: req.user.id });
  res.status(201).json({ integration: { id: integration._id, type: 'cheerio', status: integration.status, ...cheerioDetails(req, integration) } });
});

// Google Sheets/Docs aren't connected per user: the server's service account
// reads and writes any file a user shares with it, so the UI just needs its email.
const getGoogleWorkspace = asyncHandler(async (req, res) => {
  const email = serviceAccountEmail();
  res.json({ configured: Boolean(email), serviceAccountEmail: email });
});

const disconnectIntegrationHandler = asyncHandler(async (req, res) => {
  const integration = await Integration.findOne({ _id: req.params.id, userId: req.user.id });
  if (!integration) throw new ApiError(404, 'Integration not found.');

  if (integration.type === 'whatsapp') {
    await disconnectIntegration(integration._id);
  } else {
    integration.status = 'disconnected';
    integration.credsEncrypted = null;
    // Stops the webhook URL from accepting events immediately.
    if (integration.type === 'cheerio') integration.cheerio.webhookTokenHash = null;
  }
  await integration.softDelete(req.user.id);

  Sentry.logger.info('Integration disconnected', { integrationId: String(integration._id), type: integration.type });
  res.json({ message: 'Disconnected.' });
});

const listChats = asyncHandler(async (req, res) => {
  const integration = await Integration.findOne({ _id: req.params.id, userId: req.user.id, type: 'whatsapp' });
  if (!integration) throw new ApiError(404, 'Integration not found.');

  // A LID is a WhatsApp-internal identifier, not a useful source label. The
  // picker uses the stable phone/group JID cached from chat history instead.
  const chats = await WhatsAppChat.find({ integrationId: integration._id, jid: { $not: /@lid$/ } }).sort({ lastMessageAt: -1 });
  res.json({
    chats: chats.map((c) => ({
      jid: c.jid,
      name: c.name,
      isGroup: c.isGroup,
      readEnabled: c.readEnabled || false,
      lastMessageAt: c.lastMessageAt,
      lastMessageId: c.lastMessageId || null,
      lastMessageText: c.lastMessageText || null,
      lastMessageType: c.lastMessageType || null,
      lastMessageFromMe: c.lastMessageFromMe || false,
      hasIngestedMessages: c.memory?.hasIngestedMessages || false,
      ingestedMessageCount: c.memory?.ingestedMessageCount || 0,
      memoryProjectIds: c.memory?.projectIds || [],
      lastIngestedAt: c.memory?.lastIngestedAt || null,
      lastMemoryChunkIds: c.memory?.lastMemoryChunkIds || [],
    })),
  });
});

const MAX_READABLE_CHATS = 100;

/**
 * Lets Quark AI read (or stop reading) one chat on the caller's own WhatsApp.
 * Only messages arriving after reading is turned on are routed to projects;
 * earlier messages stay as lookup context for replies.
 */
const setChatReadable = asyncHandler(async (req, res) => {
  const { jid, readEnabled } = req.body || {};
  if (typeof jid !== 'string' || !jid || typeof readEnabled !== 'boolean') throw new ApiError(400, 'jid and readEnabled are required.');
  const integration = await Integration.findOne({ _id: req.params.id, userId: req.user.id, type: 'whatsapp' });
  if (!integration) throw new ApiError(404, 'Integration not found.');
  const chat = await WhatsAppChat.findOne({ integrationId: integration._id, jid });
  if (!chat) throw new ApiError(404, 'That chat was not found on this account.');
  if (readEnabled && !chat.readEnabled) {
    const count = await WhatsAppChat.countDocuments({ integrationId: integration._id, readEnabled: true });
    if (count >= MAX_READABLE_CHATS) throw new ApiError(409, `Quark AI can read up to ${MAX_READABLE_CHATS} chats per WhatsApp account.`);
  }
  chat.readEnabled = readEnabled;
  chat.readEnabledAt = readEnabled ? new Date() : null;
  await chat.save();
  // A readable chat's earlier messages are kept as lasting context.
  if (readEnabled) await WhatsAppMessage.updateMany({ integrationId: integration._id, chatJid: jid, expiresAt: { $ne: null } }, { $set: { expiresAt: null } });
  Sentry.logger.info('WhatsApp chat read permission changed', { integrationId: String(integration._id), jid, readEnabled });
  res.json({ jid, readEnabled });
});

module.exports = { setChatReadable, getGoogleWorkspace, listIntegrations, connectWhatsapp, connectEmail, connectCheerio, streamStatus, disconnectIntegration: disconnectIntegrationHandler, listChats };
