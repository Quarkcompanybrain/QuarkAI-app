// Preview or manually send one org's daily brief.
//
//   node scripts/dailyReport.js --org <orgId>                     # preview of every project, sends nothing
//   node scripts/dailyReport.js --org <orgId> --as you@x.com      # preview of one person's projects
//   node scripts/dailyReport.js --org <orgId> --hours 72          # wider window, useful on quiet test data
//   node scripts/dailyReport.js --org <orgId> --to you@x.com      # emails the preview to one address
//   node scripts/dailyReport.js --org <orgId> --send              # emails everyone who opted in, for their projects
//
// Manual runs don't create a DailyReport record, so they never block or
// replace the scheduled send.
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { connectDb } = require('../src/config/db');
const User = require('../src/models/User');
const ProjectMembership = require('../src/models/ProjectMembership');
const { buildDailyReport, deliverOrgReports } = require('../src/services/reports/dailyReport.service');
const { sendMail } = require('../src/services/email/mailer');

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

async function main() {
  const orgId = arg('org');
  if (!orgId || orgId === true) throw new Error('Usage: node scripts/dailyReport.js --org <orgId> [--hours 24] [--as email] [--send | --to email] [--out file.html]');
  const hours = Number(arg('hours')) || 24;
  const windowEnd = new Date();
  const windowStart = new Date(windowEnd.getTime() - hours * 60 * 60 * 1000);

  await connectDb();

  if (arg('send') === true) {
    const result = await deliverOrgReports({ orgId, windowStart, windowEnd });
    console.log(`[report] ${result.audienceCount} audience(s), ${result.briefs} brief(s); sent to: ${result.sentTo.join(', ') || 'nobody'}`);
    return;
  }

  let projectIds = null;
  if (typeof arg('as') === 'string') {
    const user = await User.findOne({ email: arg('as').toLowerCase() }).lean();
    if (!user) throw new Error(`No user with email ${arg('as')}.`);
    projectIds = (await ProjectMembership.find({ orgId, userId: user._id }).lean()).map((m) => m.projectId);
  }
  const { org, stats, email } = await buildDailyReport({ orgId, windowStart, windowEnd, projectIds });
  console.log(`[report] ${org.name}: ${JSON.stringify(stats)}`);
  if (!email) {
    console.log('[report] No project activity in this window; nothing to send.');
    return;
  }

  const out = path.resolve(typeof arg('out') === 'string' ? arg('out') : `daily-report-${orgId}.html`);
  fs.writeFileSync(out, `<!doctype html><meta charset="utf-8">${email.html}`);
  console.log(`[report] Preview written to ${out}`);

  if (typeof arg('to') === 'string') {
    await sendMail({ to: arg('to'), subject: email.subject, html: email.html });
    console.log(`[report] Sent to ${arg('to')}`);
  }
}

main()
  .catch((err) => {
    console.error('[report] failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
