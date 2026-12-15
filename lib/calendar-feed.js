'use strict';
// A private calendar subscription link (iCalendar, RFC 5545) so phone and
// desktop calendars show the same dates as /app/calendar. One link per
// person; only a hash of it is stored, so the full link is shown once when it
// is made. Replacing it makes the old link stop working. Each fetch is built
// with the person's current access, so a role change applies at once.

const crypto = require('node:crypto');
const { db, getUser } = require('../db');
const R = require('./resources');
const Cal = require('./calendar');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const DAYS_BACK = 30;
const DAYS_AHEAD = 70; // with DAYS_BACK, within Cal.MAX_DAYS

/** The person's link, without the token: { created_at, last_used_at, use_count } or null. */
function status(userId) {
  return db.prepare('SELECT created_at, last_used_at, use_count FROM calendar_feeds WHERE user_id = ?').get(userId) || null;
}

/** Makes a new link (replacing any old one) and returns its token. */
function create(userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare(`INSERT INTO calendar_feeds (user_id, token_hash) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = datetime('now'), last_used_at = NULL, use_count = 0`).run(userId, sha256(token));
  return token;
}

function remove(userId) {
  return db.prepare('DELETE FROM calendar_feeds WHERE user_id = ?').run(userId).changes > 0;
}

/** The user a token belongs to, if they may still use the calendar. */
function userFor(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const row = db.prepare('SELECT * FROM calendar_feeds WHERE token_hash = ?').get(sha256(token));
  if (!row) return null;
  const user = getUser(row.user_id);
  if (!user) return null;
  const ax = R.accessFor(user);
  if (!Cal.canUse(ax)) return null;
  db.prepare("UPDATE calendar_feeds SET last_used_at = datetime('now'), use_count = use_count + 1 WHERE id = ?").run(row.id);
  return { user, ax };
}

// --- iCalendar text -------------------------------------------------------

const esc = (s) => String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Lines longer than 75 octets continue on the next line after a space. */
function fold(line) {
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= 75) return line;
  const parts = []; let cur = ''; let size = 0; let limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > limit) { parts.push(cur); cur = ''; size = 0; limit = 74; }
    cur += ch; size += n;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

const ymd = (d) => d.replace(/-/g, '');
const plusDay = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const shift = (base, n) => { const x = new Date(base); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

/** The feed for one person: all-day events from 30 days back to 70 days ahead. */
function ics(ax, { publicBaseUrl = '', siteName = 'Calendar', now = new Date() } = {}) {
  const from = shift(now, -DAYS_BACK);
  const to = shift(now, DAYS_AHEAD);
  const list = Cal.events(ax, from, to);
  const host = (() => { try { return new URL(publicBaseUrl).host || 'calendar'; } catch { return 'calendar'; } })();
  const stamp = `${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${esc(siteName)}//Calendar//EN`, 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(siteName)}`, 'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
  const seen = new Map();
  for (const e of list) {
    if (e.span && !e.first) continue; // an event over several days is one entry, from its first day to its last
    const base = sha256(`${e.type}|${e.href}|${e.span ? e.span.from : e.date}|${e.title}`).slice(0, 24);
    const n = (seen.get(base) || 0) + 1; seen.set(base, n);
    const url = publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, '')}${e.href}` : e.href;
    const label = Cal.TYPE[e.type] ? Cal.TYPE[e.type].label : '';
    out.push('BEGIN:VEVENT', `UID:${base}${n > 1 ? `-${n}` : ''}@${host}`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${ymd(e.span ? e.span.from : e.date)}`, `DTEND;VALUE=DATE:${ymd(plusDay(e.span ? e.span.to : e.date))}`,
      `SUMMARY:${esc(`${e.time ? `${e.time} ` : ''}${e.title}`)}`,
      `DESCRIPTION:${esc([e.sub, label, url].filter(Boolean).join('\n'))}`,
      `CATEGORIES:${esc(label)}`, 'TRANSP:TRANSPARENT');
    if (/^https?:/.test(url)) out.push(`URL:${url}`);
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR');
  return `${out.map(fold).join('\r\n')}\r\n`;
}

module.exports = { status, create, remove, userFor, ics, fold, esc, TOKEN_RE, DAYS_BACK, DAYS_AHEAD };
