const Sentry = require('@sentry/node');
const { randomUUID } = require('crypto');
const Integration = require('../../models/Integration');
const { candidateProjects, routeItems } = require('./routing');
const { accountOwnerName } = require('./projectContext');
const { isAiPaused, nextRetry, shouldReport } = require('../../utils/aiErrors');

const CLAIM_MS = 10 * 60 * 1000;
const DUE_LIMIT = 40;

function dueRouting(now) {
  return { 'routing.status': 'pending', $or: [{ 'routing.nextAttemptAt': null }, { 'routing.nextAttemptAt': { $lte: now } }] };
}

async function recoverExpiredRoutingClaims(Model) {
  const now = new Date();
  await Model.updateMany(
    { 'routing.status': 'routing', 'routing.claimExpiresAt': { $lte: now } },
    { $set: { 'routing.status': 'pending', 'routing.claimId': null, 'routing.claimExpiresAt': null, 'routing.nextAttemptAt': now } }
  );
}

/** Files a routed item under its project; it then waits for that project's ingestion worker. */
async function applyRoute(Model, item, claimId, projectId, reason = null) {
  const decidedAt = new Date();
  const routed = Boolean(projectId);
  await Model.updateOne(
    { _id: item._id, 'routing.claimId': claimId },
    {
      $set: {
        'routing.status': routed ? 'routed' : 'none',
        'routing.projectId': projectId || null,
        'routing.decidedAt': decidedAt,
        'routing.reason': routed ? null : reason || 'Not about any of the owner’s projects.',
        'routing.claimId': null,
        'routing.claimExpiresAt': null,
        'routing.nextAttemptAt': null,
        ingestionStatus: routed ? 'pending' : 'processed',
      },
      ...(routed ? { $push: { projectIngestions: { projectId, status: 'pending' } } } : {}),
    }
  );
}

async function failRoute(Model, item, claimId, err) {
  const retry = nextRetry(err, item.routing?.attempts || 1);
  await Model.updateOne(
    { _id: item._id, 'routing.claimId': claimId },
    {
      $set: {
        'routing.status': retry ? 'pending' : 'failed',
        'routing.reason': err.message?.slice(0, 500) || 'Routing failed.',
        'routing.claimId': null,
        'routing.claimExpiresAt': null,
        'routing.nextAttemptAt': retry?.at || null,
        ...(retry ? {} : { ingestionStatus: 'failed' }),
      },
      ...(retry && !retry.countsAsAttempt ? { $inc: { 'routing.attempts': -1 } } : {}),
    }
  );
}

/**
 * Routes pending emails or Cheerio events, one model call per connector.
 * `describe(item)` gives the text the classifier sees; `inheritFrom(item)`
 * the project of an already-filed item in the same thread, if any.
 * Safe to call from several processes: each item is claimed first.
 */
async function routeDueItems({ Model, sortField, describe, inheritFrom, sourceDescription, pipeline }) {
  await recoverExpiredRoutingClaims(Model);
  if (isAiPaused()) return;
  const due = await Model.find(dueRouting(new Date())).sort({ [sortField]: 1 }).limit(DUE_LIMIT).select('_id integrationId').lean();
  const byIntegration = new Map();
  for (const item of due) {
    const key = String(item.integrationId);
    if (!byIntegration.has(key)) byIntegration.set(key, []);
    byIntegration.get(key).push(item._id);
  }

  for (const [integrationId, ids] of byIntegration) {
    if (isAiPaused()) return;
    const claimId = randomUUID();
    const claimed = [];
    for (const id of ids) {
      const item = await Model.findOneAndUpdate(
        { _id: id, ...dueRouting(new Date()) },
        { $set: { 'routing.status': 'routing', 'routing.claimId': claimId, 'routing.claimExpiresAt': new Date(Date.now() + CLAIM_MS) }, $inc: { 'routing.attempts': 1 } },
        { new: true }
      ).lean();
      if (item) claimed.push(item);
    }
    if (!claimed.length) continue;

    const traceId = randomUUID();
    try {
      const integration = await Integration.findById(integrationId).select('userId type emailAddress cheerio.name').lean();
      const projects = integration ? await candidateProjects(integration.userId) : [];
      if (!projects.length) {
        const reason = integration ? 'The connection’s owner is not a member of any project.' : 'The connection was removed.';
        await Promise.all(claimed.map((item) => applyRoute(Model, item, claimId, null, reason)));
        continue;
      }
      const ownerName = await accountOwnerName(integration.userId);
      const items = await Promise.all(claimed.map(async (item) => ({ id: String(item._id), text: describe(item, integration), inheritedProjectId: await inheritFrom(item) })));
      const routes = await routeItems({ items, projects, ownerName, sourceDescription: sourceDescription(integration), traceId });
      await Promise.all(claimed.map((item) => applyRoute(Model, item, claimId, routes.get(String(item._id)) || null)));
      Sentry.logger.info('Items routed to projects', {
        traceId,
        pipeline,
        integrationId,
        routed: claimed.map((item) => ({ id: String(item._id), projectId: routes.get(String(item._id)) || null })),
      });
    } catch (err) {
      await Promise.all(claimed.map((item) => failRoute(Model, item, claimId, err)));
      if (shouldReport(err)) Sentry.captureException(err, { tags: { pipeline: `${pipeline}_routing` }, extra: { traceId, integrationId, count: claimed.length } });
    }
  }
}

module.exports = { routeDueItems };
