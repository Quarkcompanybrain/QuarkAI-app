const Sentry = require('@sentry/node');
const Integration = require('../models/Integration');
const { candidateProjects } = require('../services/memory/routing');
const CheerioEvent = require('../models/CheerioEvent');
const { normalizeCheerioPayload } = require('../services/cheerio/payload');
const { triggerCheerioIngestion } = require('../services/cheerio/ingest.service');
const { hashToken } = require('../utils/crypto');
const { ApiError } = require('../utils/ApiError');
const { asyncHandler } = require('../utils/asyncHandler');

async function findCheerioIntegration(token) {
  if (!token || token.length > 100) return null;
  return Integration.findOne({ type: 'cheerio', status: 'connected', 'cheerio.webhookTokenHash': hashToken(token) });
}

// Lets a "test URL" button in a workflow builder confirm the URL works.
const checkCheerioWebhook = asyncHandler(async (req, res) => {
  const integration = await findCheerioIntegration(req.params.token);
  if (!integration) throw new ApiError(404, 'This webhook URL is not active.');
  res.json({ ok: true, message: 'Quark AI is ready to receive Cheerio events at this URL. Send them with POST.' });
});

/**
 * Receives one call from a Cheerio "send webhook" workflow step. The secret
 * in the URL is the only credential. The event is stored, routed to one of
 * the connection owner's projects and ingested by the Cheerio worker; when
 * the owner belongs to no project it is acknowledged without storing anything.
 */
const receiveCheerioWebhook = asyncHandler(async (req, res) => {
  const integration = await findCheerioIntegration(req.params.token);
  if (!integration) throw new ApiError(404, 'This webhook URL is not active.');

  await Integration.updateOne({ _id: integration._id }, { $set: { 'cheerio.lastEventAt': new Date(), lastError: null } });
  if (!(await candidateProjects(integration.userId)).length) {
    return res.status(202).json({ received: true, stored: false, reason: 'The person who connected Cheerio in Quark AI is not a member of any project yet.' });
  }

  const event = normalizeCheerioPayload(req.body);
  if (!event) return res.status(202).json({ received: true, stored: false, reason: 'The request body had no readable content.' });

  try {
    const record = await CheerioEvent.create({
      ...event,
      integrationId: integration._id,
      routing: { status: 'pending' },
    });
    Sentry.logger.info('Cheerio webhook event stored', { integrationId: String(integration._id), eventId: String(record._id), channel: event.channel, direction: event.direction });
  } catch (err) {
    if (err?.code === 11000) return res.json({ received: true, stored: false, duplicate: true });
    throw err;
  }

  triggerCheerioIngestion();
  res.status(202).json({ received: true, stored: true });
});

module.exports = { checkCheerioWebhook, receiveCheerioWebhook };
