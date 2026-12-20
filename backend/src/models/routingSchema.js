const { Schema } = require('mongoose');

/**
 * Which project one message, email or Cheerio event is about. Every readable
 * item is routed once, among the projects its connector's owner belongs to,
 * before any project ingests it (services/memory/routing.js).
 *
 * status: pending → routing (claimed) → routed (projectId set) | none | failed.
 * Null means the item is not routed at all (its chat isn't readable, or it has
 * nothing to read).
 */
function routingSchema() {
  return new Schema(
    {
      status: { type: String, enum: ['pending', 'routing', 'routed', 'none', 'failed'], default: null },
      projectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
      decidedAt: { type: Date, default: null },
      reason: { type: String, default: null },
      attempts: { type: Number, default: 0 },
      nextAttemptAt: { type: Date, default: null },
      claimId: { type: String, default: null },
      claimExpiresAt: { type: Date, default: null },
    },
    { _id: false }
  );
}

module.exports = { routingSchema };
