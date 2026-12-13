'use strict';
// In-app notifications, messaging threads, announcements and outgoing email.
// Email waits in the outbox (email_outbox) and is sent by the job runner when
// SMTP_URL is set (smtp[s]://user:pass@host:port). Logs show counts only.

const { db } = require('../db');
const mailer = require('./mailer');

/** One in-app notification (deduplicated by key), optionally emailed too. */
function notify(userId, { kind, title, body = '', link = '', dedupeKey = null, email = false }) {
  if (!userId) return null;
  const res = db.prepare(`INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`).run(userId, kind, String(title).slice(0, 200), String(body).slice(0, 2000), link, dedupeKey);
  if (res.changes && email) {
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
    if (u?.email) mailer.queue({ userId, to: u.email, kind, subject: title, body: `${body}\n\n${link ? `Open: ${link}` : ''}`.trim() });
    // A text too, for people who opted in (lib/sms.js). Links are full addresses.
    const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    require('./sms').queue(userId, { kind, text: `${title}${link && base && link.startsWith('/') ? ` ${base}${link}` : ''}` });
  }
  return res.changes ? Number(res.lastInsertRowid) : null;
}

const unreadCount = (userId) => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;
const list = (userId, limit = 100) => db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit);
const markRead = (userId, id = null) => (id
  ? db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND id = ? AND read_at IS NULL").run(userId, id)
  : db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(userId));

/** Residents of a property (with accounts) on current leases. */
function residentUsers(propertyId) {
  return db.prepare(`SELECT DISTINCT r.user_id AS id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id JOIN leases l ON l.id = lr.lease_id
    JOIN units u ON u.id = l.unit_id WHERE u.property_id = ? AND l.status IN ('active', 'notice', 'pending_signature') AND r.user_id IS NOT NULL`).all(propertyId).map((r) => r.id);
}

function announce(announcementId) {
  const a = db.prepare('SELECT * FROM announcements WHERE id = ?').get(announcementId);
  if (!a) return 0;
  let n = 0;
  for (const uid of residentUsers(a.property_id)) {
    if (notify(uid, { kind: 'announcement', title: a.title, body: a.body.slice(0, 500), link: '/app/announcements/' + a.id, dedupeKey: `announcement:${a.id}`, email: true })) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Messaging: threads between staff, residents, owners and vendors
// ---------------------------------------------------------------------------
function threadsFor(userId) {
  return db.prepare(`SELECT t.*, tp.last_read_id,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.id > tp.last_read_id AND m.sender_id IS NOT ?) AS unread,
      (SELECT body FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_body
    FROM message_threads t JOIN thread_participants tp ON tp.thread_id = t.id AND tp.user_id = ? ORDER BY t.last_message_at DESC LIMIT 200`).all(userId, userId);
}

function isParticipant(threadId, userId) {
  return Boolean(db.prepare('SELECT 1 FROM thread_participants WHERE thread_id = ? AND user_id = ?').get(threadId, userId));
}

function thread(threadId, userId) {
  if (!isParticipant(threadId, userId)) return null;
  const t = db.prepare('SELECT * FROM message_threads WHERE id = ?').get(threadId);
  const messages = db.prepare('SELECT m.*, u.display_name AS sender FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.thread_id = ? ORDER BY m.id').all(threadId);
  const people = db.prepare('SELECT u.id, u.display_name FROM thread_participants tp JOIN users u ON u.id = tp.user_id WHERE tp.thread_id = ? ORDER BY u.display_name').all(threadId);
  const last = messages.at(-1);
  if (last) db.prepare('UPDATE thread_participants SET last_read_id = ? WHERE thread_id = ? AND user_id = ?').run(last.id, threadId, userId);
  return { ...t, messages, people };
}

function startThread({ subject, fromUserId, toUserIds, body, propertyId = null, workOrderId = null }) {
  const people = [...new Set([fromUserId, ...toUserIds])].filter(Boolean);
  if (people.length < 2) throw Object.assign(new Error('Choose at least one recipient.'), { status: 400 });
  const { id } = db.prepare('INSERT INTO message_threads (subject, property_id, work_order_id, created_by) VALUES (?, ?, ?, ?) RETURNING id')
    .get(String(subject).slice(0, 200) || 'Message', propertyId, workOrderId, fromUserId);
  const ins = db.prepare('INSERT INTO thread_participants (thread_id, user_id) VALUES (?, ?)');
  for (const uid of people) ins.run(id, uid);
  reply(id, fromUserId, body);
  return id;
}

function reply(threadId, userId, body) {
  const text = String(body || '').trim().slice(0, 10000);
  if (!text) throw Object.assign(new Error('Write a message.'), { status: 400 });
  if (!isParticipant(threadId, userId)) return null;
  const { id } = db.prepare('INSERT INTO messages (thread_id, sender_id, body) VALUES (?, ?, ?) RETURNING id').get(threadId, userId, text);
  db.prepare("UPDATE message_threads SET last_message_at = datetime('now') WHERE id = ?").run(threadId);
  db.prepare('UPDATE thread_participants SET last_read_id = ? WHERE thread_id = ? AND user_id = ?').run(id, threadId, userId);
  const t = db.prepare('SELECT subject FROM message_threads WHERE id = ?').get(threadId);
  const sender = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId)?.display_name || 'Someone';
  for (const p of db.prepare('SELECT user_id FROM thread_participants WHERE thread_id = ? AND user_id != ?').all(threadId, userId)) {
    notify(p.user_id, { kind: 'message', title: `${sender}: ${t.subject}`, body: text.slice(0, 300), link: `/app/messages/${threadId}`, dedupeKey: `msg:${id}`, email: true });
  }
  return id;
}

/** People this user may message: staff of their properties, their residents, owners and vendors. */
function contactsFor(ax) {
  const rows = new Map();
  const add = (list, label) => list.forEach((u) => { if (u.id !== ax.userId && !rows.has(u.id)) rows.set(u.id, { ...u, label }); });
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  if (ax.isAdmin) {
    add(q('SELECT id, display_name, email FROM users ORDER BY display_name LIMIT 500'), 'user');
    return [...rows.values()];
  }
  const managed = 'SELECT property_id FROM property_staff WHERE user_id = ?';
  if (ax.roles.has('property_manager')) {
    add(q(`SELECT DISTINCT u.id, u.display_name, u.email FROM residents r JOIN users u ON u.id = r.user_id JOIN lease_residents lr ON lr.resident_id = r.id
      JOIN leases l ON l.id = lr.lease_id JOIN units un ON un.id = l.unit_id WHERE un.property_id IN (${managed})`, ax.userId), 'resident');
    add(q(`SELECT DISTINCT u.id, u.display_name, u.email FROM owners o JOIN users u ON u.id = o.user_id JOIN property_ownerships po ON po.owner_id = o.id WHERE po.property_id IN (${managed})`, ax.userId), 'owner');
    add(q('SELECT DISTINCT u.id, u.display_name, u.email FROM vendors v JOIN users u ON u.id = v.user_id'), 'vendor');
  }
  // Everyone else can write to the managers of the properties they are connected to.
  add(q(`SELECT DISTINCT u.id, u.display_name, u.email FROM property_staff s JOIN users u ON u.id = s.user_id WHERE s.property_id IN (
      SELECT un.property_id FROM units un JOIN leases l ON l.unit_id = un.id JOIN lease_residents lr ON lr.lease_id = l.id JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?
      UNION SELECT po.property_id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ?
      UNION SELECT w.property_id FROM work_orders w JOIN vendors v ON v.id = w.vendor_id WHERE v.user_id = ?)`, ax.userId, ax.userId, ax.userId), 'manager');
  return [...rows.values()];
}

// ---------------------------------------------------------------------------
// Email delivery (SMTP), run by the job runner
// ---------------------------------------------------------------------------
let transport = null;
function setTransport(t) { transport = t; }

async function sendOutbox({ env = process.env, from, limit = 50 } = {}) {
  if (!transport) {
    if (!env.SMTP_URL) return { sent: 0, skipped: 'no SMTP_URL' };
    transport = require('nodemailer').createTransport(env.SMTP_URL);
  }
  const sender = from || env.MAIL_FROM || 'no-reply@localhost';
  const rows = db.prepare('SELECT * FROM email_outbox WHERE sent_at IS NULL ORDER BY id LIMIT ?').all(limit);
  let sent = 0, failed = 0;
  for (const m of rows) {
    try {
      await transport.sendMail({ from: sender, to: m.to_email, subject: m.subject, text: m.body_text });
      db.prepare("UPDATE email_outbox SET sent_at = datetime('now') WHERE id = ?").run(m.id);
      sent++;
    } catch {
      failed++;
    }
  }
  return { sent, failed };
}

module.exports = { notify, unreadCount, list, markRead, announce, residentUsers, threadsFor, thread, startThread, reply, isParticipant, contactsFor, sendOutbox, setTransport };
