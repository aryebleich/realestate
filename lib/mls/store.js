'use strict';
// MLS data access. Only this module and the sync write mls_* tables. Nothing
// here writes our own listings, properties or units.

const fs = require('node:fs');
const path = require('node:path');
const { db, DATA_DIR } = require('../../db');
const { loadBoard } = require('./config');

const MEDIA_DIR = path.join(DATA_DIR, 'mls-media');
const nowTs = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

const STATUSES = ['coming_soon', 'active', 'under_contract', 'pending', 'sold', 'withdrawn', 'expired', 'unknown'];
const STATUS_LABELS = {
  coming_soon: 'Coming soon', active: 'Active', under_contract: 'Under contract', pending: 'Pending',
  sold: 'Sold', withdrawn: 'Withdrawn', expired: 'Expired', unknown: 'Unknown',
};
const LISTING_COLUMNS = [
  'listing_id', 'status', 'mls_status', 'list_price_cents', 'original_list_price_cents', 'close_price_cents',
  'property_type', 'property_subtype', 'bedrooms', 'bathrooms', 'living_area_sqft', 'lot_size_sqft', 'year_built',
  'address', 'unit_number', 'city', 'state', 'postal_code', 'latitude', 'longitude', 'remarks', 'virtual_tour_url',
  'list_agent_name', 'list_office_name', 'list_date', 'close_date', 'days_on_market', 'idx_display', 'address_display',
  'modification_ts', 'photos_ts',
];

// ---------- feeds ----------

/** Creates or updates mls_feeds rows from configuration. Feeds no longer configured are disabled, not deleted. */
function ensureFeeds(feedConfigs) {
  const keys = feedConfigs.map((f) => f.key);
  for (const f of feedConfigs) {
    loadBoard(f.board); // fail early on a bad board name
    db.prepare(`INSERT INTO mls_feeds (key, name, provider, board) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET name = excluded.name, provider = excluded.provider, board = excluded.board, enabled = 1`)
      .run(f.key, f.name, f.provider, f.board);
  }
  const placeholders = keys.map(() => '?').join(',') || "''";
  db.prepare(`UPDATE mls_feeds SET enabled = 0 WHERE key NOT IN (${placeholders})`).run(...keys);
  return listFeeds();
}

const listFeeds = () => db.prepare('SELECT * FROM mls_feeds ORDER BY id').all();
const getFeed = (id) => db.prepare('SELECT * FROM mls_feeds WHERE id = ?').get(id);
const getFeedByKey = (key) => db.prepare('SELECT * FROM mls_feeds WHERE key = ?').get(key);
const boardOf = (feed) => loadBoard(feed.board);

function acquireLock(feedId, minutes = 30) {
  const now = nowTs();
  const until = new Date(Date.now() + minutes * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return db.prepare('UPDATE mls_feeds SET lock_until = ? WHERE id = ? AND (lock_until IS NULL OR lock_until < ?)').run(until, feedId, now).changes === 1;
}
const releaseLock = (feedId) => db.prepare('UPDATE mls_feeds SET lock_until = NULL WHERE id = ?').run(feedId);

// ---------- listings ----------

function stripMedia(raw, board) {
  const copy = { ...raw };
  delete copy[board.resources.media];
  return JSON.stringify(copy);
}

/**
 * Inserts or updates one listing. Returns { id, action: created|updated|unchanged }.
 * Records status and price changes in mls_status_history. Never touches the
 * linked_property_id / linked_unit_id columns.
 */
function upsertListing(feed, mapped, raw, board, runId) {
  const rawJson = stripMedia(raw, board);
  const at = nowTs();
  const existing = db.prepare('SELECT * FROM mls_listings WHERE feed_id = ? AND listing_key = ?').get(feed.id, mapped.listing_key);
  if (!existing) {
    const cols = ['feed_id', 'listing_key', ...LISTING_COLUMNS, 'raw_json', 'first_seen_at', 'last_seen_at', 'seen_run_id'];
    const vals = [feed.id, mapped.listing_key, ...LISTING_COLUMNS.map((c) => mapped[c] ?? null), rawJson, at, at, runId];
    const id = Number(db.prepare(`INSERT INTO mls_listings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals).lastInsertRowid);
    db.prepare("INSERT INTO mls_status_history (mls_listing_id, at, status, list_price_cents, change) VALUES (?, ?, ?, ?, 'new')")
      .run(id, mapped.modification_ts, mapped.status, mapped.list_price_cents ?? null);
    return { id, action: 'created' };
  }
  db.prepare('UPDATE mls_listings SET last_seen_at = ?, seen_run_id = ? WHERE id = ?').run(at, runId, existing.id);
  const changed = existing.raw_json !== rawJson || LISTING_COLUMNS.some((c) => (existing[c] ?? null) !== (mapped[c] ?? null));
  if (!changed) return { id: existing.id, action: 'unchanged', photosChanged: false };
  // Out-of-order delivery: never let an older version overwrite a newer one.
  if (mapped.modification_ts < existing.modification_ts) return { id: existing.id, action: 'unchanged', photosChanged: false };

  db.prepare(`UPDATE mls_listings SET ${LISTING_COLUMNS.map((c) => `${c} = ?`).join(', ')}, raw_json = ? WHERE id = ?`)
    .run(...LISTING_COLUMNS.map((c) => mapped[c] ?? null), rawJson, existing.id);
  const statusChanged = existing.status !== mapped.status;
  const priceChanged = (existing.list_price_cents ?? null) !== (mapped.list_price_cents ?? null);
  if (statusChanged || priceChanged) {
    db.prepare('INSERT INTO mls_status_history (mls_listing_id, at, status, list_price_cents, change) VALUES (?, ?, ?, ?, ?)')
      .run(existing.id, mapped.modification_ts, mapped.status, mapped.list_price_cents ?? null,
        statusChanged && priceChanged ? 'status_price' : statusChanged ? 'status' : 'price');
  }
  return { id: existing.id, action: 'updated', photosChanged: existing.photos_ts !== mapped.photos_ts };
}

/** Replaces a listing's media list; cached files of removed or changed photos are deleted. */
function setMedia(listingId, media) {
  const old = db.prepare('SELECT * FROM mls_media WHERE mls_listing_id = ?').all(listingId);
  const byKey = new Map(old.map((m) => [m.media_key, m]));
  const keep = new Set();
  for (const m of media) {
    const prev = byKey.get(m.media_key);
    if (prev && prev.source_url === m.source_url && (prev.modified_ts ?? null) === (m.modified_ts ?? null)) {
      db.prepare('UPDATE mls_media SET position = ?, caption = ? WHERE id = ?').run(m.position, m.caption, prev.id);
      keep.add(prev.id);
      continue;
    }
    if (prev) {
      removeFiles([prev]);
      db.prepare('UPDATE mls_media SET position = ?, source_url = ?, caption = ?, modified_ts = ?, file_name = NULL, thumb_name = NULL, fetched_at = NULL, fetch_error = NULL, fetch_attempts = 0 WHERE id = ?')
        .run(m.position, m.source_url, m.caption, m.modified_ts, prev.id);
      keep.add(prev.id);
    } else {
      const id = db.prepare('INSERT INTO mls_media (mls_listing_id, media_key, position, source_url, caption, modified_ts) VALUES (?, ?, ?, ?, ?, ?)')
        .run(listingId, m.media_key, m.position, m.source_url, m.caption, m.modified_ts).lastInsertRowid;
      keep.add(Number(id));
    }
  }
  const gone = old.filter((m) => !keep.has(m.id));
  removeFiles(gone);
  for (const m of gone) db.prepare('DELETE FROM mls_media WHERE id = ?').run(m.id);
}

function setOpenHouses(listingId, items) {
  db.prepare('DELETE FROM mls_open_houses WHERE mls_listing_id = ?').run(listingId);
  for (const o of items) {
    db.prepare('INSERT OR IGNORE INTO mls_open_houses (mls_listing_id, open_house_key, starts_at, ends_at, remarks) VALUES (?, ?, ?, ?, ?)')
      .run(listingId, o.open_house_key, o.starts_at, o.ends_at, o.remarks);
  }
}

function removeFiles(mediaRows) {
  for (const m of mediaRows) {
    for (const name of [m.file_name, m.thumb_name]) {
      if (name) fs.rmSync(path.join(MEDIA_DIR, path.basename(name)), { force: true });
    }
  }
}

/** Deletes listings and everything attached (history, media rows and cached photo files). */
function deleteListings(ids) {
  let n = 0;
  for (const id of ids) {
    removeFiles(db.prepare('SELECT file_name, thumb_name FROM mls_media WHERE mls_listing_id = ?').all(id));
    n += db.prepare('DELETE FROM mls_listings WHERE id = ?').run(id).changes;
  }
  return n;
}

function deleteByKey(feedId, listingKey) {
  const row = db.prepare('SELECT id FROM mls_listings WHERE feed_id = ? AND listing_key = ?').get(feedId, listingKey);
  return row ? deleteListings([row.id]) : 0;
}

/** Everything from one feed (when its license ends). */
function purgeFeed(feedId) {
  const ids = db.prepare('SELECT id FROM mls_listings WHERE feed_id = ?').all(feedId).map((r) => r.id);
  const n = deleteListings(ids);
  db.prepare('UPDATE mls_feeds SET cursor_ts = NULL, cursor_key = NULL, last_full_sync_at = NULL WHERE id = ?').run(feedId);
  return n;
}

// ---------- visibility (IDX display rules) ----------

/**
 * SQL that limits listings to what a viewer may see.
 *   viewer.staff     admins and property managers: everything (internal use)
 *   viewer.signedIn  signed-in consumers: the board's signedInStatuses
 *   otherwise        the public: the board's publicStatuses
 * Consumers never see listings the MLS flags as not for internet display.
 */
function visibility(viewer = {}) {
  if (viewer.staff) return { sql: '1 = 1', params: [] };
  const feeds = listFeeds().filter((f) => f.enabled);
  if (!feeds.length) return { sql: '0 = 1', params: [] };
  const parts = [];
  const params = [];
  for (const f of feeds) {
    const statuses = viewer.signedIn ? boardOf(f).display.signedInStatuses : boardOf(f).display.publicStatuses;
    parts.push(`(l.feed_id = ? AND l.status IN (${statuses.map(() => '?').join(',') || "''"}))`);
    params.push(f.id, ...statuses);
  }
  return { sql: `l.idx_display = 1 AND (${parts.join(' OR ')})`, params };
}

const SORTS = {
  newest: 'l.first_seen_at DESC, l.id DESC',
  updated: 'l.modification_ts DESC, l.id DESC',
  price_asc: 'l.list_price_cents IS NULL, l.list_price_cents ASC, l.id',
  price_desc: 'l.list_price_cents DESC, l.id',
};

function readCriteria(q = {}) {
  const int = (v) => (/^\d{1,12}$/.test(String(v ?? '')) ? Number(v) : null);
  const str = (v, n = 100) => String(v ?? '').trim().slice(0, n);
  return {
    q: str(q.q, 200),
    city: str(q.city),
    postal_code: str(q.postal_code, 20),
    property_type: str(q.property_type, 60),
    status: STATUSES.includes(q.status) ? q.status : '',
    min_price: int(q.min_price),
    max_price: int(q.max_price),
    beds: int(q.beds),
    baths: int(q.baths),
    sort: SORTS[q.sort] ? q.sort : 'newest',
  };
}

/** WHERE clause for search criteria (prices in dollars). */
function criteriaWhere(c) {
  const where = [];
  const params = [];
  if (c.q) {
    where.push("(l.address LIKE ? ESCAPE '\\' OR l.city LIKE ? ESCAPE '\\' OR l.postal_code LIKE ? ESCAPE '\\' OR l.listing_id = ? OR l.remarks LIKE ? ESCAPE '\\')");
    const like = `%${c.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(like, like, like, c.q, like);
  }
  if (c.city) { where.push('l.city = ? COLLATE NOCASE'); params.push(c.city); }
  if (c.postal_code) { where.push('l.postal_code = ?'); params.push(c.postal_code); }
  if (c.property_type) { where.push('l.property_type = ?'); params.push(c.property_type); }
  if (c.status) { where.push('l.status = ?'); params.push(c.status); }
  if (c.min_price !== null && c.min_price !== undefined) { where.push('l.list_price_cents >= ?'); params.push(c.min_price * 100); }
  if (c.max_price !== null && c.max_price !== undefined) { where.push('l.list_price_cents <= ?'); params.push(c.max_price * 100); }
  if (c.beds) { where.push('l.bedrooms >= ?'); params.push(c.beds); }
  if (c.baths) { where.push('l.bathrooms >= ?'); params.push(c.baths); }
  return { sql: where.length ? where.join(' AND ') : '1 = 1', params };
}

function search(viewer, query = {}, { page = 1, perPage = 24 } = {}) {
  const c = readCriteria(query);
  const vis = visibility(viewer);
  const crit = criteriaWhere(c);
  const where = `${vis.sql} AND ${crit.sql}`;
  const params = [...vis.params, ...crit.params];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM mls_listings l WHERE ${where}`).get(...params).n;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const p = Math.min(Math.max(1, page), pages);
  const rows = db.prepare(`SELECT l.* FROM mls_listings l WHERE ${where} ORDER BY ${SORTS[c.sort]} LIMIT ? OFFSET ?`)
    .all(...params, perPage, (p - 1) * perPage);
  return { criteria: c, total, page: p, pages, per_page: perPage, data: rows.map((r) => withMedia(r)) };
}

function get(viewer, id) {
  if (!/^\d{1,15}$/.test(String(id))) return null;
  const vis = visibility(viewer);
  const row = db.prepare(`SELECT l.* FROM mls_listings l WHERE l.id = ? AND ${vis.sql}`).get(Number(id), ...vis.params);
  return row ? withMedia(row, true) : null;
}

function withMedia(row, full = false) {
  const media = db.prepare('SELECT * FROM mls_media WHERE mls_listing_id = ? ORDER BY position, id').all(row.id);
  const out = { ...row, media };
  if (full) {
    out.open_houses = db.prepare("SELECT * FROM mls_open_houses WHERE mls_listing_id = ? AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at").all(row.id, nowTs());
    out.history = db.prepare('SELECT at, status, list_price_cents, change FROM mls_status_history WHERE mls_listing_id = ? ORDER BY at, id').all(row.id);
  }
  return out;
}

/**
 * The fields a viewer may see, with attribution and disclaimer. Consumers do
 * not get the board's prohibited fields, withheld addresses, price/status
 * history or the raw record. Staff get everything except the raw record.
 */
function present(viewer, row) {
  const feed = getFeed(row.feed_id);
  const board = boardOf(feed);
  const d = board.display;
  const out = { ...row };
  delete out.raw_json;
  delete out.seen_run_id;
  const photosCached = board.photos.cache !== false;
  out.photos = (row.media || []).map((m) => ({
    url: photosCached ? (m.file_name ? `/mls-media/${m.file_name}` : null) : m.source_url,
    thumb_url: photosCached ? (m.thumb_name ? `/mls-media/${m.thumb_name}` : null) : m.source_url,
    caption: m.caption,
  })).filter((p) => p.url);
  delete out.media;
  if (!viewer.staff) {
    for (const field of d.prohibitedFields || []) delete out[field];
    if (!d.showAgent) delete out.list_agent_name;
    if (!row.address_display) { out.address = null; out.unit_number = null; out.latitude = null; out.longitude = null; out.address_withheld = true; }
    delete out.history;
    delete out.linked_property_id;
    delete out.linked_unit_id;
    delete out.mls_status;
  }
  out.status_label = STATUS_LABELS[row.status] || row.status;
  out.feed = { key: feed.key, name: feed.name, last_success_at: feed.last_success_at };
  out.attribution = d.attribution.replace('{office}', row.list_office_name || 'the listing brokerage').replace('{agent}', row.list_agent_name || '');
  out.disclaimer = d.disclaimer;
  out.last_updated = row.modification_ts;
  return out;
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
function headline(row) {
  const price = row.list_price_cents === null ? 'Price on request' : usd.format(row.list_price_cents / 100);
  const where = row.address_display ? [row.address, row.city].filter(Boolean).join(', ') : row.city;
  return `${price}${where ? ` · ${where}` : ''}`;
}

/** Statuses a viewer may filter by (union of the enabled feeds' display rules). */
function statusOptions(viewer) {
  if (viewer.staff) return STATUSES;
  const allowed = new Set();
  for (const f of listFeeds().filter((x) => x.enabled)) {
    const d = boardOf(f).display;
    for (const st of viewer.signedIn ? d.signedInStatuses : d.publicStatuses) allowed.add(st);
  }
  return STATUSES.filter((st) => allowed.has(st));
}

/** Cities that have listings the viewer may see (for the search form). */
function cities(viewer) {
  const vis = visibility(viewer);
  return db.prepare(`SELECT DISTINCT l.city FROM mls_listings l WHERE ${vis.sql} AND l.city IS NOT NULL ORDER BY l.city`).all(...vis.params).map((r) => r.city);
}

// ---------- compliance ----------

function logAccess({ userId = null, ip = null, channel, action, listingId = null, count = null }) {
  db.prepare('INSERT INTO mls_access_log (user_id, ip, channel, action, mls_listing_id, result_count) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, ip, channel, action, listingId, count);
}

/** Disclaimers and last-updated times of every enabled feed, for page footers. */
function feedNotices() {
  return listFeeds().filter((f) => f.enabled).map((f) => {
    const b = boardOf(f);
    return { key: f.key, name: f.name, disclaimer: b.display.disclaimer, last_success_at: f.last_success_at };
  });
}

module.exports = {
  MEDIA_DIR, STATUSES, STATUS_LABELS, SORTS, LISTING_COLUMNS, nowTs,
  ensureFeeds, listFeeds, getFeed, getFeedByKey, boardOf, acquireLock, releaseLock,
  upsertListing, setMedia, setOpenHouses, deleteListings, deleteByKey, purgeFeed,
  visibility, readCriteria, criteriaWhere, search, get, present, presentRow: present, headline, cities, statusOptions, logAccess, feedNotices,
};
