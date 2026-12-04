const ProjectSource = require('../../models/ProjectSource');
const Project = require('../../models/Project');
const User = require('../../models/User');

/**
 * What the ingestion model needs to know about the project it is saving
 * into. `sharedWith` names the other projects fed by the same WhatsApp chat or
 * mailbox: a team group linked to six client projects is read once per
 * project, and without this list the model files every message under
 * whichever project it happens to be processing.
 */
async function buildProjectContext(project, { integrationId = null, chatJid = null } = {}) {
  if (!project) return null;
  let sharedWith = [];
  if (integrationId) {
    const siblings = await ProjectSource.find({
      integrationId,
      ...(chatJid ? { chatJid } : { sourceType: 'email' }),
      projectId: { $ne: project._id },
    })
      .select('projectId')
      .lean();
    const ids = [...new Set(siblings.map((source) => String(source.projectId)))];
    if (ids.length) sharedWith = await Project.find({ _id: { $in: ids } }).select('name description').lean();
  }
  return {
    name: project.name,
    description: project.description,
    websiteUrl: project.websiteUrl,
    sharedWith: sharedWith.map((p) => p.name),
    // Every project fed by this chat, this one first, for message routing.
    linkedProjects: [{ _id: project._id, name: project.name, description: project.description }, ...sharedWith],
  };
}

/** The name of the person whose WhatsApp or mailbox is connected, so memories name them instead of saying "you". */
async function accountOwnerName(userId) {
  if (!userId) return null;
  const user = await User.findById(userId).select('name email').lean();
  return user?.name?.trim() || user?.email?.split('@')[0] || null;
}

module.exports = { buildProjectContext, accountOwnerName };
