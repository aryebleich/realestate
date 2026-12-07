'use strict';
// Outgoing email goes through an outbox table. No mail provider is configured
// yet (a decision for the platform owner), so messages stay in the outbox and
// are shown in the app. Logs show counts only, never addresses or contents.

const { db } = require('../db');

function queue({ userId = null, to, kind, subject, body }) {
  if (!to || !/^[^@\s]+@[^@\s]+$/.test(to)) return null;
  return Number(db.prepare('INSERT INTO email_outbox (to_user_id, to_email, kind, subject, body_text) VALUES (?, ?, ?, ?, ?)')
    .run(userId, to, kind, String(subject).slice(0, 200), String(body).slice(0, 20000)).lastInsertRowid);
}

const pending = () => db.prepare('SELECT COUNT(*) AS n FROM email_outbox WHERE sent_at IS NULL').get().n;

/** Admin email addresses: ADMIN_EMAILS plus users with the admin role. */
function adminRecipients(extra = []) {
  const rows = db.prepare("SELECT id, email FROM users WHERE role = 'admin' AND email IS NOT NULL").all();
  const seen = new Map(rows.map((r) => [r.email.toLowerCase(), r.id]));
  for (const e of extra) if (!seen.has(e)) seen.set(e, null);
  return [...seen].map(([email, userId]) => ({ email, userId }));
}

module.exports = { queue, pending, adminRecipients };
