const nodemailer = require('nodemailer');
const env = require('../../config/env');

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: env.gmailUser, pass: env.gmailAppPassword },
});

// Marks every email Quark sends as machine-generated (RFC 3834). A recipient
// whose mailbox is connected to Quark would otherwise have the daily brief
// ingested back into memory and reported again the next day.
const GENERATED_HEADER = 'X-Quark-AI-Generated';

async function sendMail({ to, subject, html }) {
  return transporter.sendMail({
    from: `Quark AI <${env.gmailUser}>`,
    to,
    subject,
    html,
    headers: { 'Auto-Submitted': 'auto-generated', [GENERATED_HEADER]: 'true' },
  });
}

module.exports = { sendMail, GENERATED_HEADER };
