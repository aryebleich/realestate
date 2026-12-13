'use strict';
// Text messages (an adapter for Twilio). Off until TWILIO_ACCOUNT_SID,
// TWILIO_AUTH_TOKEN and TWILIO_FROM (a number, or a Messaging Service id
// starting MG) are set; without them texts wait in the outbox and everything
// still shows in the app.
//
// 1. A person opts in on their Notifications page: phone number plus a consent
//    box (the consent wording needs attorney review). Only opted-in people get
//    texts, and only for notifications that are also emailed.
// 2. Texts wait in sms_outbox. The 5-minute job sends them outside quiet hours
//    (default 9pm to 8am in SMS_TIMEZONE, America/New_York unless set). Texts
//    older than two days are dropped as stale.
// 3. Replies come to /webhooks/twilio (signed by Twilio). STOP and its synonyms
//    opt the number out, START opts it back in, HELP answers with who we are.
//    Only the keyword is kept, never the message text.
// Logs show counts only, never numbers or message text.

const crypto = require('node:crypto');
const { db } = require('../db');

const CONSENT_VERSION = '2026-12';
const CONSENT_TEXT = 'I agree to get text messages about my account (rent reminders, payment and maintenance updates) at this number. '
  + 'Message frequency varies. Message and data rates may apply. Reply STOP to stop, HELP for help. Consent is not a condition of renting.';
const ATTORNEY_NOTE = 'needs attorney review';
const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout', 'revoke']);
const START_WORDS = new Set(['start', 'unstop', 'yes', 'subscribe']);
const HELP_WORDS = new Set(['help', 'info']);
const STALE_HOURS = 48;
const MAX_LEN = 320; // two segments at most

const err = (status, message) => Object.assign(new Error(message), { status });

// The HTTP client; tests swap it for a recorded one.
const adapter = { fetch: (...a) => fetch(...a) };

const enabled = (env = process.env) => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);

/** A phone number in E.164 (+15551234567). US numbers may be typed without +1. */
function normalizePhone(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (raw.startsWith('+')) return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  if (digits.length === 10 && /^[2-9]\d{2}[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1') && /^[2-9]\d{2}[2-9]/.test(digits.slice(1))) return `+${digits}`;
  return null;
}

/** "(•••) •••-4567" — enough to recognise, not enough to copy. */
const maskPhone = (p) => (p ? `•••-•••-${String(p).slice(-4)}` : '');

const contactFor = (userId) => db.prepare('SELECT * FROM sms_contacts WHERE user_id = ?').get(userId) || null;
const isOptedIn = (c) => Boolean(c && !c.opted_out_at);

function optIn(userId, { phone, consent, ip = null }) {
  const p = normalizePhone(phone);
  if (!p) throw err(400, 'Enter a mobile number, like 555-123-4567 (or +44… for other countries).');
  if (!consent) throw err(400, 'Tick the box to agree to texts.');
  db.prepare(`INSERT INTO sms_contacts (user_id, phone, consent_at, consent_version, consent_ip) VALUES (?, ?, datetime('now'), ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET phone = excluded.phone, consent_at = excluded.consent_at, consent_version = excluded.consent_version,
      consent_ip = excluded.consent_ip, opted_out_at = NULL, opt_out_source = NULL, updated_at = datetime('now')`).run(userId, p, CONSENT_VERSION, ip ? String(ip).slice(0, 64) : null);
  return contactFor(userId);
}

function optOut(userId, source = 'settings') {
  const r = db.prepare("UPDATE sms_contacts SET opted_out_at = datetime('now'), opt_out_source = ?, updated_at = datetime('now') WHERE user_id = ? AND opted_out_at IS NULL").run(source, userId);
  db.prepare("UPDATE sms_outbox SET status = 'cancelled' WHERE user_id = ? AND status = 'queued'").run(userId);
  return r.changes > 0;
}

/** Queue a text for a person who opted in. Returns the outbox id or null. */
function queue(userId, { kind, text }) {
  const c = contactFor(userId);
  if (!isOptedIn(c)) return null;
  const site = process.env.SITE_NAME || 'Terrastone Realty';
  let body = `${site}: ${String(text).replace(/\s+/g, ' ').trim()}`;
  const tail = ' Reply STOP to opt out.';
  if (body.length + tail.length > MAX_LEN) body = `${body.slice(0, MAX_LEN - tail.length - 1)}…`;
  return Number(db.prepare('INSERT INTO sms_outbox (user_id, to_phone, kind, body) VALUES (?, ?, ?, ?)').run(userId, c.phone, kind, body + tail).lastInsertRowid);
}

/** The local hour in the configured time zone (never the server's own zone). */
function localHour(now = new Date(), env = process.env) {
  const tz = env.SMS_TIMEZONE || 'America/New_York';
  const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now);
  return Number(h);
}

/** Quiet hours, "21-8" by default (from 9pm up to 8am). SMS_QUIET=off turns them off. */
function isQuiet(now = new Date(), env = process.env) {
  const q = env.SMS_QUIET ?? '21-8';
  if (q === 'off') return false;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(q);
  if (!m) return false;
  const [from, to] = [Number(m[1]), Number(m[2])];
  const h = localHour(now, env);
  return from > to ? (h >= from || h < to) : (h >= from && h < to);
}

async function twilioSend({ to, body }, env = process.env) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const form = { To: to, Body: body };
  if (/^MG[0-9a-f]{32}$/i.test(env.TWILIO_FROM)) form.MessagingServiceSid = env.TWILIO_FROM; else form.From = env.TWILIO_FROM;
  const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const res = await adapter.fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: 'POST', headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form), signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Send what is waiting. Run by the 5-minute job. */
async function sendOutbox({ env = process.env, now = new Date(), limit = 50 } = {}) {
  const expired = db.prepare(`UPDATE sms_outbox SET status = 'expired' WHERE status = 'queued' AND created_at < datetime(?, '-${STALE_HOURS} hours')`)
    .run(now.toISOString().replace('T', ' ').slice(0, 19)).changes;
  if (!enabled(env)) return { sent: 0, expired, skipped: 'Twilio is not set up' };
  if (isQuiet(now, env)) return { sent: 0, expired, held: 'quiet hours' };
  const rows = db.prepare(`SELECT o.* FROM sms_outbox o JOIN sms_contacts c ON c.user_id = o.user_id AND c.opted_out_at IS NULL
    WHERE o.status = 'queued' ORDER BY o.id LIMIT ?`).all(limit);
  let sent = 0, failed = 0;
  for (const m of rows) {
    let out;
    try { out = await twilioSend({ to: m.to_phone, body: m.body }, env); } catch (e) { out = { ok: false, data: { message: e.message } }; }
    if (out.ok) {
      db.prepare("UPDATE sms_outbox SET status = 'sent', sent_at = datetime('now'), attempts = attempts + 1, provider_id = ?, error = NULL WHERE id = ?").run(String(out.data.sid || '').slice(0, 64), m.id);
      sent++;
    } else {
      failed++;
      const code = Number(out.data.code) || 0;
      // 21610: the number replied STOP at the carrier. Respect it here too.
      if (code === 21610) optOut(m.user_id, 'reply');
      const attempts = m.attempts + 1;
      const final = code === 21610 || code === 21211 || code === 21614 || attempts >= 3;
      db.prepare('UPDATE sms_outbox SET attempts = ?, status = ?, error = ? WHERE id = ?')
        .run(attempts, final ? 'failed' : 'queued', `${out.status || ''} ${code || ''} ${String(out.data.message || 'send failed').slice(0, 160)}`.trim(), m.id);
    }
  }
  // Texts for people who opted out while queued are cancelled, not sent.
  db.prepare(`UPDATE sms_outbox SET status = 'cancelled' WHERE status = 'queued' AND user_id IN (SELECT user_id FROM sms_contacts WHERE opted_out_at IS NOT NULL)`).run();
  if (sent || failed) console.log(`[sms] sent ${sent}, failed ${failed}`);
  return { sent, failed, expired };
}

/** Twilio's request signature: HMAC-SHA1 over the URL plus sorted form fields. */
function signature(url, params, token) {
  const data = Object.keys(params).sort().reduce((s, k) => s + k + params[k], url);
  return crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf8')).digest('base64');
}

function verifySignature(url, params, sig, token) {
  if (!sig || !token) return false;
  const a = Buffer.from(signature(url, params, token));
  const b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const keywordOf = (body) => {
  const w = String(body || '').trim().toLowerCase().replace(/[^a-z]/g, '');
  if (STOP_WORDS.has(w)) return 'stop';
  if (START_WORDS.has(w)) return 'start';
  if (HELP_WORDS.has(w)) return 'help';
  return 'other';
};

/** An incoming text. Returns the reply text (or '' for none). */
function inbound({ From, Body }, env = process.env) {
  const from = normalizePhone(From);
  if (!from) return '';
  const keyword = keywordOf(Body);
  const people = db.prepare('SELECT user_id, opted_out_at FROM sms_contacts WHERE phone = ?').all(from);
  db.prepare('INSERT INTO sms_inbound (from_phone, keyword, matched) VALUES (?, ?, ?)').run(from, keyword, people.length ? 1 : 0);
  const site = env.SITE_NAME || 'Terrastone Realty';
  if (keyword === 'stop') {
    for (const p of people) optOut(p.user_id, 'reply');
    return ''; // the carrier (Twilio Advanced Opt-Out) sends the confirmation
  }
  if (keyword === 'start') {
    // Only people who agreed before are opted back in.
    db.prepare("UPDATE sms_contacts SET opted_out_at = NULL, opt_out_source = NULL, updated_at = datetime('now') WHERE phone = ? AND opted_out_at IS NOT NULL").run(from);
    return '';
  }
  if (keyword === 'help') return `${site}: account texts. Reply STOP to opt out. For help, sign in and send us a message, or call your property office.`;
  return people.length ? `${site}: this number does not take replies. Sign in to message your property team. Reply STOP to opt out.` : '';
}

const twiml = (text) => `<?xml version="1.0" encoding="UTF-8"?><Response>${text ? `<Message>${text.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</Message>` : ''}</Response>`;

function summary() {
  const s = db.prepare(`SELECT
      (SELECT COUNT(*) FROM sms_outbox WHERE status = 'queued') AS queued,
      (SELECT COUNT(*) FROM sms_outbox WHERE status = 'sent' AND sent_at >= datetime('now', '-30 days')) AS sent30,
      (SELECT COUNT(*) FROM sms_outbox WHERE status = 'failed' AND created_at >= datetime('now', '-30 days')) AS failed30,
      (SELECT COUNT(*) FROM sms_contacts WHERE opted_out_at IS NULL) AS opted_in`).get();
  return s;
}

module.exports = {
  CONSENT_TEXT, CONSENT_VERSION, ATTORNEY_NOTE, adapter, enabled, normalizePhone, maskPhone, contactFor, isOptedIn,
  optIn, optOut, queue, localHour, isQuiet, sendOutbox, signature, verifySignature, keywordOf, inbound, twiml, summary,
};
