const User = require('../../models/User');

/**
 * What the ingestion model needs to know about the project it is saving into.
 * Items reach a project only after routing chose it among the connector
 * owner's projects (services/memory/routing.js).
 */
function buildProjectContext(project, { routed = false } = {}) {
  if (!project) return null;
  return { name: project.name, description: project.description, websiteUrl: project.websiteUrl, routed };
}

/** The name of the person whose WhatsApp or mailbox is connected, so memories name them instead of saying "you". */
async function accountOwnerName(userId) {
  if (!userId) return null;
  const user = await User.findById(userId).select('name email').lean();
  return user?.name?.trim() || user?.email?.split('@')[0] || null;
}

module.exports = { buildProjectContext, accountOwnerName };
