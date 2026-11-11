'use strict';
const nodemailer = require('nodemailer');

// Sends real email through SMTP when SMTP_HOST is set. Otherwise emails are kept in
// `outbox` (and printed to the console outside production) so development and tests work.
function createMailer() {
  const outbox = [];
  if (!process.env.SMTP_HOST) {
    return {
      configured: false,
      outbox,
      async send(m) {
        outbox.push(m);
        if (outbox.length > 50) outbox.shift();
        if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
          console.log(`\n[dev email] to: ${m.to}\nsubject: ${m.subject}\n${m.text}\n`);
        }
      },
    };
  }
  const port = Number(process.env.SMTP_PORT || 587);
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  const from = process.env.MAIL_FROM || 'FishMessaging <no-reply@localhost>';
  return { configured: true, outbox, send: (m) => transport.sendMail({ from, ...m }) };
}

module.exports = { createMailer };
