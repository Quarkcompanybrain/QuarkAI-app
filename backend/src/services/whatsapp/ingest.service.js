const Sentry = require('@sentry/node');
const { randomUUID } = require('crypto');
const { v4: uuidv4 } = require('uuid');
const Project = require('../../models/Project');
const Integration = require('../../models/Integration');
const File = require('../../models/File');
const WhatsAppChat = require('../../models/WhatsAppChat');
const WhatsAppMessage = require('../../models/WhatsAppMessage');
const WhatsAppIngestionBatch = require('../../models/WhatsAppIngestionBatch');
const { decideAndStore } = require('../memory/ingest.service');
const { buildProjectContext, accountOwnerName } = require('../memory/projectContext');
const { candidateProjects, canFeedProject, routeChatMessages } = require('../memory/routing');
const { replyChains, formatReplyChain } = require('../memory/replyContext');
const { splitFileIntoChunks } = require('../memory/split.service');
const { uploadBuffer } = require('../storage/s3.service');
const { processFile } = require('../processing/processFile');
const { SUPPORTED_MIME_TYPES } = require('../file_handlers/registry');
const { normalizeMessageContent } = require('baileys');
const env = require('../../config/env');
const { isAiPaused, nextRetry, shouldReport } = require('../../utils/aiErrors');

const MAX_UNSPLIT_MESSAGE_LENGTH = 2000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const BATCH_CLAIM_MS = 5 * 60 * 1000;
const ATTACHMENT_CLAIM_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// WhatsApp documents use the same supported-format registry as uploaded
// files: images, PDF, DOCX, PPTX, XLSX, CSV, TXT, and Markdown.
const SUPPORTED_ATTACHMENT_MIME_TYPES = new Set(SUPPORTED_MIME_TYPES);
const batchTimers = new Map();
let batchWorkerTimer = null;
let batchWorkerRunning = false;

function describeMessage(message) {
  const m = normalizeMessageContent(message.message) || message.message;
  if (!m) return { text: null, messageType: 'unknown', contextInfo: null, attachment: null };
  if (typeof m.conversation === 'string') return { text: m.conversation.trim() || null, messageType: 'text', contextInfo: null, attachment: null };
  if (m.extendedTextMessage) return { text: m.extendedTextMessage.text?.trim() || null, messageType: 'extended_text', contextInfo: m.extendedTextMessage.contextInfo, attachment: null };
  if (m.imageMessage) return {
    text: m.imageMessage.caption?.trim() || null,
    messageType: 'image',
    contextInfo: m.imageMessage.contextInfo,
    attachment: { mimeType: m.imageMessage.mimetype || 'image/jpeg', filename: m.imageMessage.fileName || null, sizeBytes: Number(m.imageMessage.fileLength) || null },
  };
  if (m.documentMessage) return {
    text: m.documentMessage.caption?.trim() || null,
    messageType: 'document',
    contextInfo: m.documentMessage.contextInfo,
    attachment: { mimeType: m.documentMessage.mimetype || '', filename: m.documentMessage.fileName || null, sizeBytes: Number(m.documentMessage.fileLength) || null },
  };
  // Keep a video caption as text knowledge, but intentionally never download
  // video or audio binaries in this release.
  if (m.videoMessage) return { text: m.videoMessage.caption?.trim() || null, messageType: 'video', contextInfo: m.videoMessage.contextInfo, attachment: null };
  if (m.audioMessage) return { text: null, messageType: 'audio', contextInfo: m.audioMessage.contextInfo, attachment: null };
  return { text: null, messageType: Object.keys(m)[0] || 'unknown', contextInfo: null, attachment: null };
}

function isSupportedAttachment(attachment) {
  return Boolean(attachment && SUPPORTED_ATTACHMENT_MIME_TYPES.has(attachment.mimeType) && (!attachment.sizeBytes || attachment.sizeBytes <= MAX_ATTACHMENT_BYTES));
}

function attachmentFilename(attachment, sentAt) {
  if (attachment.filename) return attachment.filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-180);
  const extension = attachment.mimeType === 'application/pdf' ? 'pdf' : attachment.mimeType.includes('wordprocessingml') ? 'docx' : attachment.mimeType.split('/')[1] || 'bin';
  return `whatsapp-${sentAt.toISOString().replace(/[:.]/g, '-')}.${extension}`;
}

function messageSentAt(message) {
  const timestamp = Number(message.messageTimestamp);
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000) : new Date();
}

function chatJidCandidates(message) {
  return [...new Set([message.key?.remoteJid, message.key?.remoteJidAlt].filter(Boolean))];
}

function preferredChatJid(candidates) {
  return candidates.find((jid) => jid.endsWith('@s.whatsapp.net')) || candidates[0];
}

function senderPhoneNumber(senderJid) {
  const number = senderJid?.split('@')[0]?.split(':')[0] || '';
  return /^\d+$/.test(number) ? number : null;
}

function resolveSender({ message, integration, chatJid, isGroup, existingChat, senderChat }) {
  const fromMe = Boolean(message.key?.fromMe);
  const ownJid = integration.phoneNumber ? `${integration.phoneNumber}@s.whatsapp.net` : null;
  const senderJid = fromMe
    ? message.key?.participant || ownJid || chatJid
    : message.key?.participant || chatJid;
  const eventName = message.pushName?.trim();
  const senderName = fromMe
    ? 'You'
    : eventName || senderChat?.name || (!isGroup ? existingChat?.name : null) || senderJid;

  return { fromMe, senderJid, senderName, senderPhoneNumber: senderPhoneNumber(senderJid) };
}

async function createMessageRecord(data) {
  try {
    return await WhatsAppMessage.create(data);
  } catch (err) {
    if (err?.code === 11000) return null;
    throw err;
  }
}

async function messageCandidates(text, traceId) {
  return text.length <= MAX_UNSPLIT_MESSAGE_LENGTH ? [text] : splitFileIntoChunks({ kind: 'text', text }, 'WhatsApp message', { traceId });
}

/**
 * WhatsApp mentions arrive as "@<number>" (a phone number or an anonymous
 * LID). Map each to the participant's name where the chat has seen them
 * write, so memories name people instead of copying the number.
 */
async function resolveMentionNames(messages) {
  if (!messages.length) return new Map();
  const numbers = new Set();
  for (const message of messages) for (const match of (message.content || '').matchAll(/@(\d{6,})/g)) numbers.add(match[1]);
  if (!numbers.size) return new Map();
  const { integrationId, chatJid } = messages[0];
  const senders = await WhatsAppMessage.find({
    integrationId,
    chatJid,
    senderName: { $nin: [null, ''] },
    senderJid: { $in: [...numbers].flatMap((number) => [`${number}@lid`, `${number}@s.whatsapp.net`]) },
  })
    .select('senderJid senderName')
    .lean();
  return new Map(senders.map((sender) => [sender.senderJid.split('@')[0], sender.senderName]));
}

function withMentionNames(text, names) {
  return (text || '').replace(/@(\d{6,})/g, (_, number) => `@${names.get(number) || 'a group member'}`);
}

/**
 * The batch as the ingestion model sees it. Senders are named (the connected
 * account's own messages carry its owner's name, not "You"); ids are labelled
 * as internal so they are used for tool calls but never copied into memory.
 */
function batchTranscript(messages, ownerName, mentionNames = new Map(), chains = new Map()) {
  return `WhatsApp message batch. Each recordId is an internal database id: include every supporting recordId in sourceMessageIds, but never write ids into memory text.\n\n${messages.map((message, index) => {
    const sender = message.fromMe ? ownerName || 'the account owner' : message.senderName || message.senderPhoneNumber || 'Unknown sender';
    return `Message ${index + 1}\n- recordId: ${message._id}\n- WhatsApp message id (internal): ${message.messageId}\n- Sent at: ${message.sentAt.toISOString()}\n- Sender: ${sender}${message.fromMe ? ' (the person who connected this WhatsApp account)' : ''}\n- Sender id (internal, for get_whatsapp_chat_context only): ${message.senderJid || 'unknown'}\n- Sender phone: ${message.senderPhoneNumber || 'unknown'}\n- Chat: ${message.chatName || 'Unnamed chat'}\n- Group: ${message.isGroup ? 'yes' : 'no'}\n- Type: ${message.messageType}\n- Mentions (internal ids): ${(message.mentionedJids || []).join(', ') || 'none'}${message.quotedMessageId ? `\n- Reply to message id (internal): ${message.quotedMessageId}${chains.has(String(message._id)) ? '' : ' (not stored; use get_whatsapp_chat_context to look around this time)'}` : ''}${formatReplyChain(chains.get(String(message._id)), ownerName, '', (text) => withMentionNames(text, mentionNames))}\n- Text: ${withMentionNames(message.content, mentionNames)}`;
  }).join('\n\n')}`;
}

function overallMessageStatus(projectIngestions) {
  if (projectIngestions.some((entry) => entry.status === 'pending' || entry.status === 'processing')) return 'pending';
  const hasIngested = projectIngestions.some((entry) => entry.memoryChunkIds?.length);
  const hasFailed = projectIngestions.some((entry) => entry.status === 'failed');
  return hasFailed ? (hasIngested ? 'partial' : 'failed') : 'processed';
}

async function refreshMessageIngestionSummary(messageId) {
  const message = await WhatsAppMessage.findById(messageId).select('projectIngestions').lean();
  if (!message) return;
  await WhatsAppMessage.updateOne(
    { _id: messageId },
    {
      $set: {
        hasIngestedMemory: message.projectIngestions.some((entry) => entry.memoryChunkIds?.length),
        ingestionStatus: overallMessageStatus(message.projectIngestions),
      },
    }
  );
}

async function ingestTextForProject({ messageRecord, project, integration, text, projectContext, traceId }) {
  const candidates = await messageCandidates(text, traceId);
  const chunkIds = [];
  let skippedCount = 0;
  const ownerName = await accountOwnerName(integration.userId);
  const replyTo = messageRecord.quotedMessageId ? formatReplyChain((await replyChains([messageRecord])).get(String(messageRecord._id)), ownerName) || null : undefined;
  for (const [chunkIndex, candidate] of candidates.entries()) {
    const outcome = await decideAndStore({
      orgId: project.orgId,
      projectId: project._id,
      ownerId: integration.userId,
      sourceType: 'whatsapp',
      text: candidate,
      projectContext,
      metadata: {
        integrationId: integration._id,
        chatJid: messageRecord.chatJid,
        chatName: messageRecord.chatName,
        sender: messageRecord.senderJid,
        senderName: messageRecord.senderName,
        senderPhoneNumber: messageRecord.senderPhoneNumber,
        fromMe: messageRecord.fromMe,
        ownerName: messageRecord.fromMe ? ownerName : undefined,
        replyTo,
        sourceMessageId: messageRecord._id,
        whatsappMessageId: messageRecord.messageId,
        messageTimestamp: messageRecord.sentAt,
        chunkIndex,
        traceId,
      },
    });
    if (outcome.action === 'skipped') skippedCount++;
    if (outcome.chunkId) chunkIds.push(outcome.chunkId);
  }
  return { chunkIds, skippedCount, totalCount: candidates.length };
}

// WhatsApp media can only be downloaded while the live message event is at
// hand, so it is uploaded once when the message arrives; the project the
// message is routed to then gets a File pointing at that upload.
async function uploadAttachment({ buffer, attachment, integrationId, sentAt }) {
  const filename = attachmentFilename(attachment, sentAt);
  const s3Key = `integrations/${integrationId}/whatsapp/${uuidv4()}-${filename}`;
  await uploadBuffer({ key: s3Key, buffer, mimeType: attachment.mimeType });
  return { s3Key, filename, mimeType: attachment.mimeType, sizeBytes: buffer.length };
}

async function createAttachmentFile({ messageRecord, project, integration, traceId }) {
  const { attachment } = messageRecord;
  const file = await File.create({
    orgId: project.orgId,
    projectId: project._id,
    ownerId: integration.userId,
    s3Key: attachment.s3Key,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes || 0,
    sourceType: 'whatsapp',
    whatsapp: {
      integrationId: integration._id,
      sourceMessageId: messageRecord._id,
      chatJid: messageRecord.chatJid,
      chatName: messageRecord.chatName,
      sender: messageRecord.senderJid,
      senderName: messageRecord.senderName,
      senderPhoneNumber: messageRecord.senderPhoneNumber,
      fromMe: messageRecord.fromMe,
      messageTimestamp: messageRecord.sentAt,
    },
  });
  Sentry.logger.info('WhatsApp attachment filed for AI processing', { traceId, fileId: String(file._id), messageId: messageRecord.messageId, projectId: String(project._id) });
  return file._id;
}

// Two kinds of per-chat work share one lease collection: routing a chat's new
// messages ("route|integration|chat") and ingesting what was routed to one
// project ("integration|chat|project").
function routingKey({ integrationId, chatJid }) {
  return ['route', integrationId, chatJid].map(String).join('|');
}

function batchGroupKey({ integrationId, chatJid, projectId }) {
  return [integrationId, chatJid, projectId].map(String).join('|');
}

async function acquireLease(key) {
  const lockId = randomUUID();
  const now = new Date();
  try {
    const lease = await WhatsAppIngestionBatch.findOneAndUpdate(
      { key, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
      { $set: { lockId, lockedUntil: new Date(Date.now() + BATCH_CLAIM_MS) } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();
    return lease?.lockId === lockId ? lockId : null;
  } catch (err) {
    // Two PM2 processes can race to create the first lease document. The
    // unique key makes one winner; the other simply tries again on the next poll.
    if (err?.code === 11000) return null;
    throw err;
  }
}

async function releaseLease(key, lockId) {
  if (!lockId) return;
  await WhatsAppIngestionBatch.updateOne({ key, lockId }, { $set: { lockId: null, lockedUntil: null, lastCompletedAt: new Date() } });
}

function scheduleOnce(key, delayMs, run, pipeline) {
  if (batchTimers.has(key)) return;
  const timer = setTimeout(() => {
    batchTimers.delete(key);
    run().catch((err) => Sentry.captureException(err, { tags: { pipeline }, extra: { key } }));
  }, Math.max(250, delayMs));
  timer.unref?.();
  batchTimers.set(key, timer);
}

function clearScheduled(key) {
  const timer = batchTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    batchTimers.delete(key);
  }
}

function dueFilter(now = new Date()) {
  return { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] };
}

function dueRouting(now = new Date()) {
  return { 'routing.status': 'pending', $or: [{ 'routing.nextAttemptAt': null }, { 'routing.nextAttemptAt': { $lte: now } }] };
}

function pendingProjectIngestionFilter(group, now = new Date()) {
  return { projectId: group.projectId, status: 'pending', batchEligible: true, ...dueFilter(now) };
}

// ── Routing ────────────────────────────────────────────────────────────────

function scheduleRouting(group, delayMs = env.whatsappIngestionBatchWindowMs) {
  scheduleOnce(routingKey(group), delayMs, () => processRoutingGroup(group, { force: true }), 'whatsapp_routing_timer');
}

/**
 * Claims a chat's messages that wait for routing, oldest first. Like text
 * batching, a quiet chat waits for the batch window so neighbouring messages
 * are routed together with their context.
 */
async function claimRoutingBatch(group, { force = false } = {}) {
  const candidates = await WhatsAppMessage.find({ integrationId: group.integrationId, chatJid: group.chatJid, ...dueRouting() })
    .sort({ sentAt: 1, _id: 1 })
    .limit(env.whatsappIngestionBatchMaxMessages)
    .lean();
  const messages = [];
  let chars = 0;
  for (const candidate of candidates) {
    const length = (candidate.content || '').length + 100;
    if (messages.length > 0 && chars + length > env.whatsappIngestionBatchMaxChars) break;
    messages.push(candidate);
    chars += length;
  }
  if (!messages.length) return null;

  const ageMs = Date.now() - new Date(messages[0].createdAt || messages[0].sentAt).getTime();
  if (!force && messages.length < env.whatsappIngestionBatchMaxMessages && ageMs < env.whatsappIngestionBatchWindowMs) {
    scheduleRouting(group, env.whatsappIngestionBatchWindowMs - ageMs);
    return null;
  }

  const claimId = randomUUID();
  const claimed = [];
  for (const message of messages) {
    const updated = await WhatsAppMessage.findOneAndUpdate(
      { _id: message._id, ...dueRouting() },
      { $set: { 'routing.status': 'routing', 'routing.claimId': claimId, 'routing.claimExpiresAt': new Date(Date.now() + BATCH_CLAIM_MS) }, $inc: { 'routing.attempts': 1 } },
      { new: true }
    ).lean();
    if (updated) claimed.push(updated);
  }
  return claimed.length ? { claimId, messages: claimed } : null;
}

/** Records where one claimed message goes. Text waits for its project's batch; an attachment is claimed for immediate processing. */
async function applyMessageRoute(message, claimId, projectId, reason = null) {
  const now = new Date();
  const isAttachment = Boolean(message.attachment?.s3Key);
  const result = await WhatsAppMessage.updateOne(
    { _id: message._id, 'routing.claimId': claimId },
    {
      $set: {
        'routing.status': projectId ? 'routed' : 'none',
        'routing.projectId': projectId || null,
        'routing.decidedAt': now,
        'routing.reason': projectId ? null : reason || 'Not about any of the owner’s projects.',
        'routing.claimId': null,
        'routing.claimExpiresAt': null,
        'routing.nextAttemptAt': null,
        ingestionStatus: projectId ? 'pending' : 'processed',
      },
      ...(projectId
        ? {
            $push: {
              projectIngestions: isAttachment
                ? { projectId, status: 'processing', batchEligible: false, attempts: 1, processingStartedAt: now, processingExpiresAt: new Date(now.getTime() + ATTACHMENT_CLAIM_MS) }
                : { projectId, status: 'pending', batchEligible: true },
            },
          }
        : {}),
    }
  );
  return result.modifiedCount > 0;
}

async function retryRouting(messages, claimId, err) {
  const reason = err.message?.slice(0, 500) || 'Routing failed.';
  await Promise.all(messages.map((message) => {
    const retry = nextRetry(err, message.routing?.attempts || 1);
    return WhatsAppMessage.updateOne(
      { _id: message._id, 'routing.claimId': claimId },
      {
        $set: {
          'routing.status': retry ? 'pending' : 'failed',
          'routing.reason': reason,
          'routing.claimId': null,
          'routing.claimExpiresAt': null,
          'routing.nextAttemptAt': retry?.at || null,
          ...(retry ? {} : { ingestionStatus: 'failed' }),
        },
        ...(retry && !retry.countsAsAttempt ? { $inc: { 'routing.attempts': -1 } } : {}),
      }
    );
  }));
}

/**
 * Routes a readable chat's new messages among the account owner's projects
 * (one model call per batch), then starts each project's ingestion.
 */
async function processRoutingGroup(group, { force = false } = {}) {
  const key = routingKey(group);
  clearScheduled(key);
  const leaseId = await acquireLease(key);
  if (!leaseId) return;
  const traceId = randomUUID();
  const textProjects = new Set();
  const attachmentEntries = [];
  let claimed = null;
  try {
    if (isAiPaused()) return;
    claimed = await claimRoutingBatch(group, { force });
    if (!claimed) return;
    const { claimId, messages } = claimed;

    const integration = await Integration.findById(group.integrationId).lean();
    const projects = integration ? await candidateProjects(integration.userId) : [];
    if (!projects.length) {
      const reason = integration ? 'The account owner is not a member of any project.' : 'WhatsApp integration is no longer available.';
      await Promise.all(messages.map((message) => applyMessageRoute(message, claimId, null, reason)));
      return;
    }

    const ownerName = await accountOwnerName(integration.userId);
    const routes = await routeChatMessages({ messages, projects, ownerName, traceId });
    for (const message of messages) {
      const projectId = routes.get(String(message._id)) || null;
      const applied = await applyMessageRoute(message, claimId, projectId);
      if (!applied || !projectId) continue;
      if (message.attachment?.s3Key) attachmentEntries.push({ messageId: message._id, projectId });
      else textProjects.add(projectId);
    }
    Sentry.logger.info('WhatsApp chat batch routed', {
      traceId,
      group,
      routed: messages.map((message) => ({ id: String(message._id), projectId: routes.get(String(message._id)) || null })),
    });
  } catch (err) {
    if (claimed?.messages?.length) {
      await retryRouting(claimed.messages, claimed.claimId, err);
      if (shouldReport(err)) Sentry.captureException(err, { tags: { pipeline: 'whatsapp_routing' }, extra: { traceId, group, count: claimed.messages.length } });
    } else {
      Sentry.captureException(err, { tags: { pipeline: 'whatsapp_routing_claim' }, extra: { group } });
    }
  } finally {
    await releaseLease(key, leaseId);
    scheduleRouting(group);
  }

  for (const projectId of textProjects) {
    processTextBatchGroup({ ...group, projectId }, { force: true }).catch((err) => {
      Sentry.captureException(err, { tags: { pipeline: 'whatsapp_text_batch_after_routing' }, extra: { group, projectId } });
    });
  }
  for (const entry of attachmentEntries) {
    runAttachmentEntry({ ...entry, traceId }).catch((err) => {
      Sentry.captureException(err, { tags: { pipeline: 'whatsapp_attachment_after_routing' }, extra: { ...entry } });
    });
  }
}

// ── Text ingestion per project ─────────────────────────────────────────────

async function completeBatchEntry(messageId, group, batchId, { status, reason, chunkIds = [] }) {
  const result = await WhatsAppMessage.updateOne(
    { _id: messageId, projectIngestions: { $elemMatch: { projectId: group.projectId, status: 'processing', batchId } } },
    {
      $set: {
        'projectIngestions.$.status': status,
        'projectIngestions.$.reason': reason,
        'projectIngestions.$.memoryChunkIds': chunkIds,
        'projectIngestions.$.processedAt': new Date(),
        'projectIngestions.$.processingStartedAt': null,
        'projectIngestions.$.processingExpiresAt': null,
        'projectIngestions.$.nextAttemptAt': null,
      },
    }
  );
  if (result.modifiedCount) await refreshMessageIngestionSummary(messageId);
}

function projectIngestionFor(message, projectId) {
  return message.projectIngestions?.find((entry) => String(entry.projectId) === String(projectId));
}

// Every message in a failed batch either goes back to pending for a later
// attempt or, once its attempts run out (or the error can't be fixed by
// retrying), is marked failed.
async function retryBatchEntries(messages, group, batchId, err) {
  const reason = err.message?.slice(0, 500) || 'Batch ingestion failed.';
  await Promise.all(messages.map(async (message) => {
    // `message` is the pre-claim snapshot; the claim added one attempt.
    const attempts = (projectIngestionFor(message, group.projectId)?.attempts || 0) + 1;
    const retry = nextRetry(err, attempts);
    if (!retry) {
      await completeBatchEntry(message._id, group, batchId, { status: 'failed', reason });
      return;
    }
    await WhatsAppMessage.updateOne(
      { _id: message._id, projectIngestions: { $elemMatch: { projectId: group.projectId, status: 'processing', batchId } } },
      {
        $set: {
          'projectIngestions.$.status': 'pending',
          'projectIngestions.$.reason': reason,
          'projectIngestions.$.batchId': null,
          'projectIngestions.$.processingStartedAt': null,
          'projectIngestions.$.processingExpiresAt': null,
          'projectIngestions.$.nextAttemptAt': retry.at,
        },
        ...(retry.countsAsAttempt ? {} : { $inc: { 'projectIngestions.$.attempts': -1 } }),
      }
    );
  }));
}

function scheduleTextBatch(group, delayMs = env.whatsappIngestionBatchWindowMs) {
  scheduleOnce(batchGroupKey(group), delayMs, () => processTextBatchGroup(group, { force: true }), 'whatsapp_text_batch_timer');
}

async function claimTextBatch(group, { force = false } = {}) {
  const candidates = await WhatsAppMessage.find({
    integrationId: group.integrationId,
    chatJid: group.chatJid,
    content: { $type: 'string', $ne: '' },
    projectIngestions: { $elemMatch: pendingProjectIngestionFilter(group) },
  })
    .sort({ sentAt: 1, _id: 1 })
    .limit(env.whatsappIngestionBatchMaxMessages)
    .lean();

  const messages = [];
  let chars = 0;
  for (const candidate of candidates) {
    const textLength = candidate.content.length;
    if (messages.length > 0 && chars + textLength > env.whatsappIngestionBatchMaxChars) break;
    messages.push(candidate);
    chars += textLength;
  }
  if (!messages.length) return null;

  const ageMs = Date.now() - new Date(messages[0].createdAt || messages[0].sentAt).getTime();
  if (!force && messages.length < env.whatsappIngestionBatchMaxMessages && ageMs < env.whatsappIngestionBatchWindowMs) {
    scheduleTextBatch(group, env.whatsappIngestionBatchWindowMs - ageMs);
    return null;
  }

  const batchId = randomUUID();
  const expiresAt = new Date(Date.now() + BATCH_CLAIM_MS);
  const claimed = [];
  for (const message of messages) {
    const updated = await WhatsAppMessage.findOneAndUpdate(
      { _id: message._id, projectIngestions: { $elemMatch: pendingProjectIngestionFilter(group) } },
      {
        $set: {
          'projectIngestions.$.status': 'processing',
          'projectIngestions.$.batchId': batchId,
          'projectIngestions.$.processingStartedAt': new Date(),
          'projectIngestions.$.processingExpiresAt': expiresAt,
          'projectIngestions.$.nextAttemptAt': null,
          'projectIngestions.$.reason': null,
        },
        $inc: { 'projectIngestions.$.attempts': 1 },
      },
      { new: true }
    ).lean();
    if (updated) claimed.push(message);
  }
  if (claimed.length) {
    Sentry.logger.info('WhatsApp text batch claimed', {
      batchId,
      group,
      messageIds: claimed.map((message) => String(message._id)),
      count: claimed.length,
      characters: claimed.reduce((total, message) => total + message.content.length, 0),
    });
  }
  return claimed.length ? { batchId, messages: claimed } : null;
}

async function processTextBatchGroup(group, { force = false } = {}) {
  const key = batchGroupKey(group);
  clearScheduled(key);
  const leaseId = await acquireLease(key);
  if (!leaseId) return;
  let batchId = null;
  let messages = [];
  const traceId = randomUUID();
  try {
    const claimed = await claimTextBatch(group, { force });
    if (!claimed) return;

    ({ batchId, messages } = claimed);
    const [integration, project] = await Promise.all([
      Integration.findById(group.integrationId).lean(),
      Project.findById(group.projectId).select('name description websiteUrl orgId').lean(),
    ]);
    const stillMember = integration && project ? await canFeedProject(integration.userId, project._id) : false;
    if (!integration || !project || !stillMember) {
      const reason = !integration ? 'WhatsApp integration is no longer available.' : !project ? 'Project is no longer available.' : 'The account owner is no longer a member of this project.';
      await Promise.all(messages.map((message) => completeBatchEntry(message._id, group, batchId, { status: 'skipped', reason })));
      Sentry.logger.info('WhatsApp text batch skipped', { traceId, batchId, group, reason });
      return;
    }

    const ownerName = await accountOwnerName(integration.userId);
    const projectContext = buildProjectContext(project, { routed: true });
    const chains = await replyChains(messages);
    // Names for @mentions in the batch and in the messages it replies to.
    const mentionNames = await resolveMentionNames([...messages, ...[...chains.values()].flat()]);
    const outcome = await decideAndStore({
      orgId: project.orgId,
      projectId: project._id,
      ownerId: integration.userId,
      sourceType: 'whatsapp',
      text: batchTranscript(messages, ownerName, mentionNames, chains),
      projectContext,
      metadata: {
        integrationId: integration._id,
        chatJid: group.chatJid,
        chatName: messages[messages.length - 1].chatName,
        sourceMessageId: messages[0]._id,
        batchMessageIds: messages.map((message) => String(message._id)),
        messageTimestamp: messages[messages.length - 1].sentAt,
        isBatch: true,
        traceId,
      },
    });
    const chunkIdsByMessageId = new Map(messages.map((message) => [String(message._id), []]));
    for (const action of outcome.actions || []) {
      for (const messageId of action.sourceMessageIds || []) {
        const chunkIds = chunkIdsByMessageId.get(String(messageId));
        if (chunkIds && action.chunkId) chunkIds.push(action.chunkId);
      }
    }
    await Promise.all(messages.map(async (message) => {
      const chunkIds = [...new Set(chunkIdsByMessageId.get(String(message._id)) || [])];
      await completeBatchEntry(message._id, group, batchId, {
        status: chunkIds.length ? 'ingested' : 'skipped',
        reason: chunkIds.length ? null : 'No lasting information found.',
        chunkIds,
      });
    }));

    const linked = messages.flatMap((message) => chunkIdsByMessageId.get(String(message._id)) || []);
    if (linked.length) {
      await updateChatMemorySummary({
        integrationId: group.integrationId,
        chatJid: group.chatJid,
        projectIds: [group.projectId],
        messageId: messages[messages.length - 1].messageId,
        chunkIds: [...new Set(linked)],
        messageCount: messages.filter((message) => (chunkIdsByMessageId.get(String(message._id)) || []).length > 0).length,
      });
    }
    Sentry.logger.info('WhatsApp text batch completed', { traceId, batchId, group, outcome, messageCount: messages.length, linkedChunkIds: [...new Set(linked)] });
  } catch (err) {
    if (batchId && messages.length) {
      await retryBatchEntries(messages, group, batchId, err);
      if (shouldReport(err)) Sentry.captureException(err, { tags: { pipeline: 'whatsapp_text_batch' }, extra: { traceId, batchId, group, messageIds: messages.map((message) => String(message._id)) } });
      Sentry.logger.info('WhatsApp text batch failed', { traceId, batchId, group, error: err.message });
    } else {
      Sentry.captureException(err, { tags: { pipeline: 'whatsapp_text_batch_claim' }, extra: { group } });
    }
  } finally {
    await releaseLease(key, leaseId);
    // If more messages arrived while this batch was processing, start their
    // own coalescing window instead of leaving them pending until the poller.
    scheduleTextBatch(group);
  }
}

// ── Worker ─────────────────────────────────────────────────────────────────

async function recoverExpiredClaims() {
  const now = new Date();
  const [batches, routing] = await Promise.all([
    WhatsAppMessage.updateMany(
      { projectIngestions: { $elemMatch: { status: 'processing', processingExpiresAt: { $lte: now } } } },
      {
        $set: {
          'projectIngestions.$[entry].status': 'pending',
          'projectIngestions.$[entry].batchId': null,
          'projectIngestions.$[entry].processingStartedAt': null,
          'projectIngestions.$[entry].processingExpiresAt': null,
          'projectIngestions.$[entry].nextAttemptAt': now,
          'projectIngestions.$[entry].reason': 'Recovered after an interrupted worker.',
        },
      },
      { arrayFilters: [{ 'entry.status': 'processing', 'entry.processingExpiresAt': { $lte: now } }] }
    ),
    WhatsAppMessage.updateMany(
      { 'routing.status': 'routing', 'routing.claimExpiresAt': { $lte: now } },
      { $set: { 'routing.status': 'pending', 'routing.claimId': null, 'routing.claimExpiresAt': null, 'routing.nextAttemptAt': now } }
    ),
  ]);
  if (batches.modifiedCount || routing.modifiedCount) {
    Sentry.logger.info('WhatsApp worker recovered expired claims', { ingestion: batches.modifiedCount, routing: routing.modifiedCount });
  }
}

/** Runs (or schedules) every group whose oldest waiting message has had its batch window. */
async function runDueGroups(groups, run, schedule) {
  for (const entry of groups) {
    const group = entry._id;
    const ageMs = Date.now() - new Date(entry.oldestCreatedAt).getTime();
    if (entry.count >= env.whatsappIngestionBatchMaxMessages || ageMs >= env.whatsappIngestionBatchWindowMs) await run(group);
    else schedule(group, env.whatsappIngestionBatchWindowMs - ageMs);
  }
}

async function processDueTextBatches() {
  if (batchWorkerRunning) return;
  batchWorkerRunning = true;
  try {
    await recoverExpiredClaims();
    if (isAiPaused()) return;
    await processDueAttachmentEntries();
    const now = new Date();
    const routingGroups = await WhatsAppMessage.aggregate([
      { $match: dueRouting(now) },
      { $group: { _id: { integrationId: '$integrationId', chatJid: '$chatJid' }, oldestCreatedAt: { $min: '$createdAt' }, count: { $sum: 1 } } },
      { $sort: { oldestCreatedAt: 1 } },
      { $limit: 100 },
    ]);
    await runDueGroups(routingGroups, (group) => processRoutingGroup(group), scheduleRouting);
    const ingestionGroups = await WhatsAppMessage.aggregate([
      { $match: { content: { $type: 'string', $ne: '' }, projectIngestions: { $elemMatch: { status: 'pending' } } } },
      { $unwind: '$projectIngestions' },
      { $match: { 'projectIngestions.status': 'pending', 'projectIngestions.batchEligible': true, $or: [{ 'projectIngestions.nextAttemptAt': null }, { 'projectIngestions.nextAttemptAt': { $lte: now } }] } },
      { $group: { _id: { integrationId: '$integrationId', chatJid: '$chatJid', projectId: '$projectIngestions.projectId' }, oldestCreatedAt: { $min: '$createdAt' }, count: { $sum: 1 } } },
      { $sort: { oldestCreatedAt: 1 } },
      { $limit: 100 },
    ]);
    await runDueGroups(ingestionGroups, (group) => processTextBatchGroup(group), scheduleTextBatch);
  } finally {
    batchWorkerRunning = false;
  }
}

function startWhatsAppTextBatchWorker() {
  if (batchWorkerTimer) return;
  batchWorkerTimer = setInterval(() => {
    processDueTextBatches().catch((err) => Sentry.captureException(err, { tags: { pipeline: 'whatsapp_text_batch_worker' } }));
  }, Math.max(1_000, env.whatsappIngestionBatchPollMs));
  batchWorkerTimer.unref?.();
  processDueTextBatches().catch((err) => Sentry.captureException(err, { tags: { pipeline: 'whatsapp_text_batch_worker_start' } }));
}

async function updateChatMemorySummary({ integrationId, chatJid, projectIds, messageId, chunkIds, messageCount = 1 }) {
  await WhatsAppChat.findOneAndUpdate(
    { integrationId, jid: chatJid },
    {
      $set: {
        'memory.hasIngestedMessages': true,
        'memory.lastIngestedAt': new Date(),
        'memory.lastIngestedMessageId': messageId,
        'memory.lastMemoryChunkIds': chunkIds,
      },
      $addToSet: { 'memory.projectIds': { $each: projectIds } },
      $inc: { 'memory.ingestedMessageCount': messageCount },
    }
  );
}

// ── Live events ────────────────────────────────────────────────────────────

/**
 * Persists every live message. In a chat the account owner lets Quark AI
 * read, a message with text or a supported attachment then waits for routing
 * (attachments are uploaded right away: WhatsApp media can't be fetched later).
 */
async function handleIncomingMessage(integrationId, message, { downloadMedia } = {}) {
  const traceId = randomUUID();
  const eventChatJid = message.key?.remoteJid;
  const messageId = message.key?.id;
  if (!eventChatJid || !messageId) return;

  Sentry.logger.info('WhatsApp ingestion received message event', { traceId, integrationId: String(integrationId), message });

  const jidCandidates = chatJidCandidates(message);
  const preferredJid = preferredChatJid(jidCandidates);
  // Baileys may deliver a LID as the event JID with the phone JID as its
  // alternate; prefer whichever of them is the readable chat already known.
  const knownChats = jidCandidates.length ? await WhatsAppChat.find({ integrationId, jid: { $in: jidCandidates } }) : [];
  const existingChat = knownChats.find((chat) => chat.readEnabled) || knownChats.find((chat) => chat.jid === preferredJid) || knownChats[0] || null;
  const chatJid = existingChat?.jid || preferredJid;
  if (!chatJid) {
    Sentry.logger.info('WhatsApp ingestion stopped without a canonical chat', { traceId, integrationId: String(integrationId), messageId, jidCandidates });
    return;
  }

  const integration = await Integration.findById(integrationId);
  if (!integration) {
    Sentry.logger.info('WhatsApp ingestion stopped because integration is missing', { traceId, integrationId: String(integrationId), messageId, chatJid });
    return;
  }

  const { text, messageType, contextInfo, attachment } = describeMessage(message);
  const isGroup = chatJid.endsWith('@g.us');
  const sentAt = messageSentAt(message);
  const rawSenderJid = message.key?.fromMe
    ? message.key?.participant || (integration.phoneNumber ? `${integration.phoneNumber}@s.whatsapp.net` : null)
    : message.key?.participant || chatJid;
  const senderChat = rawSenderJid ? await WhatsAppChat.findOne({ integrationId, jid: rawSenderJid }).lean() : null;
  const sender = resolveSender({ message, integration, chatJid, isGroup, existingChat, senderChat });
  Sentry.logger.info('WhatsApp ingestion resolved message metadata', { traceId, messageId, chatJid, jidCandidates, readEnabled: Boolean(existingChat?.readEnabled), text, messageType, attachment, isGroup, sentAt, sender });
  const chat = await WhatsAppChat.findOneAndUpdate(
    { integrationId, jid: chatJid },
    {
      $set: {
        isGroup,
        lastMessageAt: sentAt,
        lastMessageId: messageId,
        lastMessageText: text,
        lastMessageType: messageType,
        lastMessageFromMe: Boolean(message.key.fromMe),
      },
      $setOnInsert: { name: isGroup ? existingChat?.name || chatJid : sender.senderName || chatJid },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  const messageRecord = await createMessageRecord({
    integrationId,
    messageId,
    chatJid,
    eventChatJid,
    eventChatJidAlt: message.key?.remoteJidAlt || null,
    chatName: chat.name || chatJid,
    isGroup,
    senderJid: sender.senderJid,
    senderName: sender.senderName,
    senderPhoneNumber: sender.senderPhoneNumber,
    fromMe: sender.fromMe,
    messageType,
    content: text || null,
    quotedMessageId: contextInfo?.stanzaId || null,
    mentionedJids: contextInfo?.mentionedJid || [],
    sentAt,
  });
  if (!messageRecord) {
    Sentry.logger.info('WhatsApp ingestion skipped duplicate message event', { traceId, messageId, chatJid });
    return;
  }
  Sentry.logger.info('WhatsApp ingestion persisted message', { traceId, messageRecord });

  if (!chat.readEnabled) {
    messageRecord.ingestionStatus = 'not_subscribed';
    // Messages from chats Quark AI may not read are only kept for a while, as
    // context in case reading is turned on later (which clears this).
    messageRecord.expiresAt = new Date(Date.now() + env.whatsappUnlinkedMessageRetentionDays * DAY_MS);
    await messageRecord.save();
    return;
  }

  let attachmentError = null;
  if (isSupportedAttachment(attachment)) {
    try {
      if (!downloadMedia) throw new Error('WhatsApp media downloader is unavailable.');
      const buffer = await downloadMedia();
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('WhatsApp attachment download returned no data.');
      if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('WhatsApp attachment exceeds the 25 MB limit.');
      messageRecord.attachment = await uploadAttachment({ buffer, attachment, integrationId, sentAt });
      Sentry.logger.info('WhatsApp attachment uploaded', { traceId, messageId, chatJid, attachment: messageRecord.attachment });
    } catch (err) {
      attachmentError = err;
      Sentry.logger.info('WhatsApp attachment download failed', { traceId, messageId, chatJid, attachment, error: err.message });
    }
  }

  if (!text && !messageRecord.attachment) {
    const reason = attachmentError
      ? `Attachment could not be downloaded: ${attachmentError.message}`.slice(0, 500)
      : attachment ? 'Attachment type or size is not supported.' : 'Message has no searchable text or supported attachment.';
    messageRecord.ingestionStatus = attachmentError ? 'failed' : 'processed';
    messageRecord.routing = { status: attachmentError ? 'failed' : null, reason };
    await messageRecord.save();
    return;
  }

  messageRecord.routing = { status: 'pending' };
  await messageRecord.save();
  const group = { integrationId: messageRecord.integrationId, chatJid };
  scheduleRouting(group);
  // Cheap bookkeeping: lets a full batch route right away instead of waiting
  // for the next worker poll or timer.
  processRoutingGroup(group).catch((err) => Sentry.captureException(err, { tags: { pipeline: 'whatsapp_routing_enqueue' }, extra: { group } }));
}

// ── Attachments ────────────────────────────────────────────────────────────

async function finishAttachmentEntry(messageId, projectId, fields, inc = null) {
  const result = await WhatsAppMessage.updateOne(
    { _id: messageId, projectIngestions: { $elemMatch: { projectId, status: 'processing' } } },
    {
      $set: Object.fromEntries(
        Object.entries({ nextAttemptAt: null, ...fields, processingStartedAt: null, processingExpiresAt: null }).map(([key, value]) => [`projectIngestions.$.${key}`, value])
      ),
      ...(inc ? { $inc: Object.fromEntries(Object.entries(inc).map(([key, value]) => [`projectIngestions.$.${key}`, value])) } : {}),
    }
  );
  if (result.modifiedCount) await refreshMessageIngestionSummary(messageId);
}

/**
 * Evaluates one claimed (attachment message, project) entry: the caption as
 * text and the uploaded attachment as a File in that project. A temporary AI
 * failure puts the entry back to pending for the retry worker.
 */
async function runAttachmentEntry({ messageId, projectId, traceId = randomUUID() }) {
  const messageRecord = await WhatsAppMessage.findById(messageId).lean();
  const entry = messageRecord && projectIngestionFor(messageRecord, projectId);
  if (!entry || entry.status !== 'processing') return;

  const chunkIds = [...(entry.memoryChunkIds || []).map(String)];
  let fileId = entry.fileIds?.[0] || null;
  let skippedCount = 0;
  try {
    const [integration, project] = await Promise.all([
      Integration.findById(messageRecord.integrationId).lean(),
      Project.findById(projectId).select('name description websiteUrl orgId').lean(),
    ]);
    const stillMember = integration && project ? await canFeedProject(integration.userId, project._id) : false;
    if (!integration || !project || !stillMember || !messageRecord.attachment?.s3Key) {
      const reason = !integration ? 'WhatsApp integration is no longer available.' : !project ? 'Project is no longer available.' : !stillMember ? 'The account owner is no longer a member of this project.' : 'The attachment was not stored.';
      await finishAttachmentEntry(messageId, projectId, { status: 'skipped', reason, processedAt: new Date() });
      return;
    }
    Sentry.logger.info('WhatsApp project ingestion started', { traceId, messageId: messageRecord.messageId, projectId: String(projectId), attempt: entry.attempts, fileId });

    const projectContext = buildProjectContext(project, { routed: true });
    if (!fileId) {
      fileId = await createAttachmentFile({ messageRecord, project, integration, traceId });
      await WhatsAppMessage.updateOne(
        { _id: messageId, projectIngestions: { $elemMatch: { projectId, status: 'processing' } } },
        { $set: { 'projectIngestions.$.fileIds': [fileId] } }
      );
    }

    if (messageRecord.content && !entry.memoryChunkIds?.length) {
      const textResult = await ingestTextForProject({ messageRecord, project, integration, text: messageRecord.content, projectContext, traceId });
      chunkIds.push(...textResult.chunkIds.map(String));
      skippedCount += textResult.skippedCount;
    }

    const fileResult = await processFile(fileId, { traceId });
    chunkIds.push(...(fileResult.chunkIds || []).map(String));
    if (!fileResult.chunkIds?.length) skippedCount++;

    const memoryChunkIds = [...new Set(chunkIds)];
    await finishAttachmentEntry(messageId, projectId, {
      status: memoryChunkIds.length ? (skippedCount ? 'partial' : 'ingested') : 'skipped',
      reason: memoryChunkIds.length ? null : 'No lasting information found.',
      memoryChunkIds,
      fileIds: [fileId],
      processedAt: new Date(),
    });
    if (memoryChunkIds.length) {
      await updateChatMemorySummary({ integrationId: messageRecord.integrationId, chatJid: messageRecord.chatJid, projectIds: [projectId], messageId: messageRecord.messageId, chunkIds: memoryChunkIds });
    }
    Sentry.logger.info('WhatsApp project ingestion completed', { traceId, messageId: messageRecord.messageId, projectId: String(projectId), memoryChunkIds, fileId });
  } catch (err) {
    const retry = nextRetry(err, entry.attempts);
    const memoryChunkIds = [...new Set(chunkIds)];
    const reason = err.message?.slice(0, 500) || 'Ingestion failed.';
    if (retry) {
      await finishAttachmentEntry(
        messageId,
        projectId,
        { status: 'pending', reason, memoryChunkIds, fileIds: fileId ? [fileId] : [], nextAttemptAt: retry.at },
        retry.countsAsAttempt ? null : { attempts: -1 }
      );
    } else {
      await finishAttachmentEntry(messageId, projectId, {
        status: memoryChunkIds.length ? 'partial' : 'failed',
        reason,
        memoryChunkIds,
        fileIds: fileId ? [fileId] : [],
        processedAt: new Date(),
      });
    }
    if (shouldReport(err)) {
      Sentry.captureException(err, { tags: { pipeline: 'whatsapp_ingest_project' }, extra: { traceId, projectId: String(projectId), messageId: messageRecord.messageId, attempts: entry.attempts, retryAt: retry?.at || null } });
    }
    Sentry.logger.info('WhatsApp project ingestion failed', { traceId, messageId: messageRecord.messageId, projectId: String(projectId), error: err.message, retryAt: retry?.at || null });
  }
}

/** Claims and reruns attachment entries whose retry time has come. */
async function processDueAttachmentEntries() {
  const now = new Date();
  const dueEntry = { status: 'pending', batchEligible: false, nextAttemptAt: { $ne: null, $lte: now } };
  const due = await WhatsAppMessage.find({ projectIngestions: { $elemMatch: dueEntry } })
    .sort({ sentAt: 1 })
    .limit(20)
    .select('projectIngestions')
    .lean();
  for (const message of due) {
    for (const entry of message.projectIngestions) {
      if (isAiPaused()) return;
      if (entry.status !== 'pending' || entry.batchEligible || !entry.nextAttemptAt || entry.nextAttemptAt > now) continue;
      const claimedAt = new Date();
      const claimed = await WhatsAppMessage.updateOne(
        { _id: message._id, projectIngestions: { $elemMatch: { ...dueEntry, projectId: entry.projectId } } },
        {
          $set: {
            'projectIngestions.$.status': 'processing',
            'projectIngestions.$.processingStartedAt': claimedAt,
            'projectIngestions.$.processingExpiresAt': new Date(claimedAt.getTime() + ATTACHMENT_CLAIM_MS),
            'projectIngestions.$.nextAttemptAt': null,
          },
          $inc: { 'projectIngestions.$.attempts': 1 },
        }
      );
      if (claimed.modifiedCount) await runAttachmentEntry({ messageId: message._id, projectId: entry.projectId });
    }
  }
}

module.exports = { handleIncomingMessage, startWhatsAppTextBatchWorker };
