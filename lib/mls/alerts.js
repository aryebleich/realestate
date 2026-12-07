'use strict';
// Saved MLS searches and new-match alerts. After each sync, every saved search
// counts listings that are new since it was last checked. "instant" searches
// get an email right away, "daily" ones at most once a day, "none" only an
// in-app count. Alerts only include listings the user may see (IDX rules).

const { db } = require('../../db');
const mailer = require('../mailer');

const ALERTS = ['none', 'instant', 'daily'];
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

function list(userId) {
  return db.prepare('SELECT * FROM mls_saved_searches WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(userId)
    .map((s) => ({ ...s, criteria: JSON.parse(s.criteria_json) }));
}

function create(userId, { name, criteria, alert = 'daily' }) {
  const S = require('./store');
  const c = S.readCriteria(criteria || {});
  const clean = Object.fromEntries(Object.entries(c).filter(([k, v]) => v !== '' && v !== null && k !== 'sort'));
  const count = db.prepare('SELECT COUNT(*) AS n FROM mls_saved_searches WHERE user_id = ?').get(userId).n;
  if (count >= 50) throw Object.assign(new Error('You can save up to 50 searches.'), { status: 400 });
  const label = String(name || '').trim().slice(0, 100) || describe(clean);
  const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM mls_listings').get().m;
  const id = db.prepare('INSERT INTO mls_saved_searches (user_id, name, criteria_json, alert, last_listing_id) VALUES (?, ?, ?, ?, ?)')
    .run(userId, label, JSON.stringify(clean), ALERTS.includes(alert) ? alert : 'daily', maxId).lastInsertRowid;
  return Number(id);
}

function update(userId, id, { alert }) {
  if (!ALERTS.includes(alert)) return false;
  return db.prepare('UPDATE mls_saved_searches SET alert = ? WHERE id = ? AND user_id = ?').run(alert, id, userId).changes === 1;
}
const remove = (userId, id) => db.prepare('DELETE FROM mls_saved_searches WHERE id = ? AND user_id = ?').run(id, userId).changes === 1;
/** Called when the user opens the search: clears the new-match count. */
const markSeen = (userId, id) => db.prepare('UPDATE mls_saved_searches SET new_matches = 0 WHERE id = ? AND user_id = ?').run(id, userId);

function describe(c) {
  const parts = [];
  if (c.q) parts.push(`"${c.q}"`);
  if (c.city) parts.push(c.city);
  if (c.postal_code) parts.push(c.postal_code);
  if (c.property_type) parts.push(c.property_type.replace(/_/g, ' '));
  if (c.beds) parts.push(`${c.beds}+ beds`);
  if (c.baths) parts.push(`${c.baths}+ baths`);
  if (c.min_price) parts.push(`from ${usd.format(c.min_price)}`);
  if (c.max_price) parts.push(`up to ${usd.format(c.max_price)}`);
  if (c.status) parts.push(c.status.replace(/_/g, ' '));
  return parts.join(', ') || 'All MLS listings';
}

function queryString(c) {
  return new URLSearchParams(Object.entries(c).filter(([, v]) => v !== '' && v !== null && v !== undefined).map(([k, v]) => [k, String(v)])).toString();
}

/** Finds new matches for every saved search; queues alert emails where due. */
function processSavedSearches({ publicBaseUrl = '', now = new Date() } = {}) {
  const S = require('./store');
  const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const dayAgo = new Date(now.getTime() - 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const vis = S.visibility({ signedIn: true });
  const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM mls_listings').get().m;
  const searches = db.prepare(`SELECT s.*, u.email FROM mls_saved_searches s JOIN users u ON u.id = s.user_id`).all();
  let emails = 0;
  for (const s of searches) {
    if (s.alert === 'daily' && s.last_checked_at > dayAgo) continue;
    const crit = S.criteriaWhere(S.readCriteria(JSON.parse(s.criteria_json)));
    const rows = db.prepare(`SELECT l.id, l.address, l.address_display, l.city, l.list_price_cents, l.bedrooms, l.bathrooms FROM mls_listings l
        WHERE ${vis.sql} AND ${crit.sql} AND l.id > ? AND l.id <= ? ORDER BY l.id DESC`)
      .all(...vis.params, ...crit.params, s.last_listing_id, maxId);
    db.prepare('UPDATE mls_saved_searches SET last_checked_at = ?, last_listing_id = ?, new_matches = new_matches + ? WHERE id = ?').run(nowIso, maxId, rows.length, s.id);
    if (!rows.length || s.alert === 'none') continue;
    const lines = rows.slice(0, 10).map((r) => {
      const where = r.address_display ? [r.address, r.city].filter(Boolean).join(', ') : (r.city || 'Address on request');
      const price = r.list_price_cents === null ? 'Price on request' : usd.format(r.list_price_cents / 100);
      return `- ${price} · ${r.bedrooms ?? '?'} bd / ${r.bathrooms ?? '?'} ba · ${where}\n  ${publicBaseUrl}/mls/${r.id}`;
    });
    if (rows.length > 10) lines.push(`…and ${rows.length - 10} more.`);
    mailer.queue({
      userId: s.user_id, to: s.email, kind: 'mls_search_alert',
      subject: `${rows.length} new listing${rows.length === 1 ? '' : 's'} for "${s.name}"`,
      body: `New MLS listings match your saved search "${s.name}":\n\n${lines.join('\n')}\n\nSee all: ${publicBaseUrl}/mls?${queryString(JSON.parse(s.criteria_json))}\nChange or stop these alerts: ${publicBaseUrl}/mls/saved`,
    });
    emails++;
  }
  if (emails) console.log(`[mls] queued ${emails} saved-search alert email(s)`);
  return emails;
}

module.exports = { ALERTS, list, create, update, remove, markSeen, describe, queryString, processSavedSearches };
