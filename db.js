'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require('./lib/migrate');
const { registerAuditFunctions } = require('./lib/audit');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'realestate.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
registerAuditFunctions(db);
migrate(db, {
  dataDir: DATA_DIR,
  defaultOwnerEmail: process.env.DEFAULT_OWNER_EMAIL,
  log: (m) => console.log(`[migrate] ${m}`),
});

const PROPERTY_TYPES = ['house', 'apartment', 'condo', 'townhouse', 'land', 'commercial'];
const SORTS = {
  newest: 'l.created_at DESC, l.id DESC',
  price_asc: 'l.price ASC',
  price_desc: 'l.price DESC',
  area_desc: 'l.area_sqft DESC',
};

// ---------------------------------------------------------------------------
// Ownership scoping
//
// Every function that reads or writes private data takes an `owner` argument:
// either a user id (only that user's rows) or ALL_USERS, which only the admin
// routes pass after checking the admin role. Forgetting the argument throws,
// so an unscoped query cannot slip in by accident.
// ---------------------------------------------------------------------------
const ALL_USERS = Symbol('all-users');

function ownerFilter(owner, column = 'owner_id') {
  if (owner === ALL_USERS) return { sql: '', params: [] };
  if (!Number.isInteger(owner)) throw new TypeError('owner must be a user id or ALL_USERS');
  return { sql: ` AND ${column} = ?`, params: [owner] };
}

function requireUserId(userId) {
  if (!Number.isInteger(userId)) throw new TypeError('userId must be an integer');
  return userId;
}

// ---------------------------------------------------------------------------
// Users, settings, sessions
// ---------------------------------------------------------------------------
function defaultOwnerId() {
  return Number(db.prepare("SELECT value FROM app_meta WHERE key = 'default_owner_id'").get().value);
}

function getUser(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
}

function getUserByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim().toLowerCase()) || null;
}

// The default owner starts with a placeholder email; once DEFAULT_OWNER_EMAIL
// is set, the real owner claims it (and every pre-existing record) on sign-in.
function claimDefaultOwner(email) {
  if (!email) return;
  const normalized = email.trim().toLowerCase();
  const owner = getUser(defaultOwnerId());
  if (!owner || owner.email !== 'owner@localhost' || getUserByEmail(normalized)) return;
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(normalized, owner.id);
}

/**
 * Match a verified Google identity to a user by email, or create one.
 * Returns the user, or throws if the email is linked to another Google account.
 */
function upsertGoogleUser({ sub, email, name }, { adminEmails = [] } = {}) {
  const normalized = email.trim().toLowerCase();
  const makeAdmin = adminEmails.includes(normalized);
  let user = getUserByEmail(normalized);
  if (user) {
    if (user.google_sub && user.google_sub !== sub) {
      throw new Error('This email is linked to a different Google account.');
    }
    // An unverified password account with this email may have been created by
    // someone else. Google proves who owns the address, so that password and
    // any sessions made with it stop working.
    if (user.password_hash && !user.email_verified_at) {
      db.prepare('UPDATE users SET password_hash = NULL WHERE id = ?').run(user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    }
    db.prepare(
      `UPDATE users SET google_sub = ?, display_name = CASE WHEN display_name IN ('', 'Site owner') THEN ? ELSE display_name END,
       role = CASE WHEN ? THEN 'admin' ELSE role END, email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?`
    ).run(sub, name || normalized, makeAdmin ? 1 : 0, user.id);
  } else {
    user = db
      .prepare("INSERT INTO users (email, display_name, role, google_sub, email_verified_at) VALUES (?, ?, ?, ?, datetime('now')) RETURNING *")
      .get(normalized, name || normalized.split('@')[0], makeAdmin ? 'admin' : 'user', sub);
    db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(user.id);
  }
  return getUser(user.id);
}

function listUsers() {
  return db
    .prepare(
      `SELECT u.*, (SELECT COUNT(*) FROM listings l WHERE l.owner_id = u.id) AS listing_count,
              (SELECT group_concat(role, ',') FROM user_roles r WHERE r.user_id = u.id) AS granted_roles
       FROM users u ORDER BY u.created_at, u.id`
    )
    .all()
    .map((u) => ({ ...u, granted_roles: u.granted_roles ? u.granted_roles.split(',') : [] }));
}

function setUserRole(userId, role) {
  if (!['user', 'admin'].includes(role)) throw new Error('invalid role');
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, requireUserId(userId));
}

function getSettings(userId) {
  requireUserId(userId);
  db.prepare('INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)').run(userId);
  return db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId);
}

function updateSettings(userId, { theme, display_name }) {
  requireUserId(userId);
  getSettings(userId);
  db.prepare('UPDATE user_settings SET theme = ? WHERE user_id = ?').run(
    ['system', 'light', 'dark'].includes(theme) ? theme : 'system',
    userId
  );
  if (display_name) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(display_name, userId);
}

const SESSION_DAYS = 30;
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare(
    `INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`
  ).run(hashToken(token), requireUserId(userId));
  return token;
}

function getSessionUser(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  return (
    db
      .prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id_hash = ? AND s.expires_at > datetime('now')`
      )
      .get(hashToken(token)) || null
  );
}

function deleteSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hashToken(token));
}

function createOAuthState({ state, nonce, codeVerifier, returnTo }) {
  db.prepare("DELETE FROM oauth_states WHERE created_at < datetime('now', '-1 hour')").run();
  db.prepare('INSERT INTO oauth_states (state, nonce, code_verifier, return_to) VALUES (?, ?, ?, ?)').run(
    state, nonce, codeVerifier, returnTo
  );
}

// One-time use: the row is deleted as it is read. Valid for 10 minutes.
function consumeOAuthState(state) {
  if (!state) return null;
  const row = db
    .prepare("DELETE FROM oauth_states WHERE state = ? RETURNING *, created_at > datetime('now', '-10 minutes') AS fresh")
    .get(state);
  return row && row.fresh ? row : null;
}

function purgeExpired() {
  db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
  db.prepare("DELETE FROM oauth_states WHERE created_at < datetime('now', '-1 hour')").run();
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------
function withImages(rows) {
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const imgs = db
    .prepare(`SELECT * FROM listing_images WHERE listing_id IN (${ids.map(() => '?').join(',')}) ORDER BY position, id`)
    .all(...ids);
  for (const r of rows) r.images = imgs.filter((i) => i.listing_id === r.id);
  return rows;
}

function buildListingFilters(q) {
  const where = [];
  const params = [];
  if (q.deal_type === 'sale' || q.deal_type === 'rent') {
    where.push('l.deal_type = ?');
    params.push(q.deal_type);
  }
  if (PROPERTY_TYPES.includes(q.property_type)) {
    where.push('l.property_type = ?');
    params.push(q.property_type);
  }
  if (q.city) {
    where.push('l.city LIKE ?');
    params.push(`%${q.city}%`);
  }
  if (q.q) {
    where.push('(l.title LIKE ? OR l.description LIKE ? OR l.address LIKE ? OR l.city LIKE ?)');
    const like = `%${q.q}%`;
    params.push(like, like, like, like);
  }
  for (const [key, op, col] of [['min_price', '>=', 'price'], ['max_price', '<=', 'price'], ['bedrooms', '>=', 'bedrooms']]) {
    const n = parseInt(q[key], 10);
    if (Number.isFinite(n)) {
      where.push(`l.${col} ${op} ?`);
      params.push(n);
    }
  }
  return { where, params };
}

function paginate(whereSql, params, q, { page, perPage }) {
  const orderSql = SORTS[q.sort] || SORTS.newest;
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM listings l WHERE 1=1 ${whereSql}`).get(...params);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const current = Math.min(Math.max(1, page), pages);
  const rows = db
    .prepare(`SELECT l.* FROM listings l WHERE 1=1 ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, perPage, (current - 1) * perPage);
  return { listings: withImages(rows), total, page: current, pages };
}

/** Public marketplace search: everyone's listings that are not sold. */
function searchPublicListings(q = {}, { page = 1, perPage = 12 } = {}) {
  const { where, params } = buildListingFilters(q);
  where.push("l.status != 'sold'");
  return paginate(where.map((w) => ` AND ${w}`).join(''), params, q, { page, perPage });
}

/** Listings managed by `owner` (a user id, or ALL_USERS for admins), any status. */
function searchOwnedListings(owner, q = {}, { page = 1, perPage = 50 } = {}) {
  const { where, params } = buildListingFilters(q);
  const scope = ownerFilter(owner, 'l.owner_id');
  return paginate(where.map((w) => ` AND ${w}`).join('') + scope.sql, [...params, ...scope.params], q, { page, perPage });
}

/** A listing as shown publicly (any visitor may view it). */
function getPublicListing(id) {
  const row = db.prepare('SELECT * FROM listings WHERE id = ?').get(id);
  return row ? withImages([row])[0] : null;
}

/** A listing only if `owner` manages it; null otherwise (callers answer 404). */
function getOwnedListing(id, owner) {
  const scope = ownerFilter(owner);
  const row = db.prepare(`SELECT * FROM listings WHERE id = ?${scope.sql}`).get(id, ...scope.params);
  return row ? withImages([row])[0] : null;
}

function featuredListings(limit = 6) {
  return withImages(
    db
      .prepare(`SELECT * FROM listings WHERE status = 'active' ORDER BY featured DESC, created_at DESC, id DESC LIMIT ?`)
      .all(limit)
  );
}

function similarListings(listing, limit = 3) {
  return withImages(
    db
      .prepare(
        `SELECT * FROM listings WHERE id != ? AND status = 'active'
         AND (city = ? OR property_type = ?) AND deal_type = ?
         ORDER BY (city = ?) DESC, ABS(price - ?) LIMIT ?`
      )
      .all(listing.id, listing.city, listing.property_type, listing.deal_type, listing.city, listing.price, limit)
  );
}

function cities() {
  return db.prepare("SELECT DISTINCT city FROM listings WHERE status != 'sold' ORDER BY city").all().map((r) => r.city);
}

const LISTING_FIELDS = [
  'title', 'deal_type', 'property_type', 'status', 'price', 'address', 'city',
  'bedrooms', 'bathrooms', 'area_sqft', 'year_built', 'description', 'featured',
  'latitude', 'longitude',
];

function createListing(ownerId, data) {
  requireUserId(ownerId);
  const cols = [...LISTING_FIELDS, 'owner_id'];
  const res = db
    .prepare(`INSERT INTO listings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...LISTING_FIELDS.map((f) => data[f] ?? null), ownerId);
  return Number(res.lastInsertRowid);
}

/** Returns true if a row owned by `owner` was updated. */
function updateListing(id, owner, data) {
  const scope = ownerFilter(owner);
  const sets = LISTING_FIELDS.map((f) => `${f} = ?`).join(', ');
  const res = db
    .prepare(`UPDATE listings SET ${sets} WHERE id = ?${scope.sql}`)
    .run(...LISTING_FIELDS.map((f) => data[f] ?? null), id, ...scope.params);
  return res.changes > 0;
}

/** Deletes the listing if `owner` manages it. Returns photo filenames to remove, or null. */
function deleteListing(id, owner) {
  const listing = getOwnedListing(id, owner);
  if (!listing) return null;
  db.prepare('DELETE FROM listings WHERE id = ?').run(listing.id);
  return listing.images.map((i) => i.filename);
}

/** Adds photos to a listing `owner` manages. Returns false if not theirs. */
function addImages(listingId, owner, filenames) {
  if (!getOwnedListing(listingId, owner)) return false;
  const { maxPos } = db
    .prepare('SELECT COALESCE(MAX(position), -1) AS maxPos FROM listing_images WHERE listing_id = ?')
    .get(listingId);
  const stmt = db.prepare('INSERT INTO listing_images (listing_id, filename, position) VALUES (?, ?, ?)');
  filenames.forEach((f, i) => stmt.run(listingId, f, maxPos + 1 + i));
  return true;
}

/** Deletes a photo if its listing belongs to `owner`. Returns the image row or null. */
function deleteImage(imageId, owner) {
  const scope = ownerFilter(owner, 'l.owner_id');
  const img = db
    .prepare(
      `SELECT i.* FROM listing_images i JOIN listings l ON l.id = i.listing_id WHERE i.id = ?${scope.sql}`
    )
    .get(imageId, ...scope.params);
  if (img) db.prepare('DELETE FROM listing_images WHERE id = ?').run(img.id);
  return img || null;
}

// ---------------------------------------------------------------------------
// Inquiries: owned by the owner of the listing they are about
// ---------------------------------------------------------------------------
function createInquiry({ listing_id, name, email, phone, message, sender_user_id }) {
  const listing = listing_id ? getPublicListing(listing_id) : null;
  db.prepare(
    `INSERT INTO inquiries (listing_id, owner_id, sender_user_id, name, email, phone, message)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(listing ? listing.id : null, listing ? listing.owner_id : defaultOwnerId(),
    sender_user_id || null, name, email, phone || '', message);
}

function listInquiries(owner) {
  const scope = ownerFilter(owner, 'i.owner_id');
  return db
    .prepare(
      `SELECT i.*, l.title AS listing_title FROM inquiries i
       LEFT JOIN listings l ON l.id = i.listing_id WHERE 1=1${scope.sql}
       ORDER BY i.handled, i.created_at DESC, i.id DESC`
    )
    .all(...scope.params);
}

function setInquiryHandled(id, owner, handled) {
  const scope = ownerFilter(owner);
  return db
    .prepare(`UPDATE inquiries SET handled = ? WHERE id = ?${scope.sql}`)
    .run(handled ? 1 : 0, id, ...scope.params).changes > 0;
}

// ---------------------------------------------------------------------------
// Saved listings ("watchlist") and saved searches: always private
// ---------------------------------------------------------------------------
function saveListing(userId, listingId) {
  requireUserId(userId);
  if (!getPublicListing(listingId)) return false;
  db.prepare('INSERT OR IGNORE INTO saved_listings (user_id, listing_id) VALUES (?, ?)').run(userId, listingId);
  return true;
}

function unsaveListing(userId, listingId) {
  db.prepare('DELETE FROM saved_listings WHERE user_id = ? AND listing_id = ?').run(requireUserId(userId), listingId);
}

function isSaved(userId, listingId) {
  return Boolean(
    db.prepare('SELECT 1 FROM saved_listings WHERE user_id = ? AND listing_id = ?').get(requireUserId(userId), listingId)
  );
}

function listSavedListings(userId) {
  return withImages(
    db
      .prepare(
        `SELECT l.* FROM saved_listings s JOIN listings l ON l.id = s.listing_id
         WHERE s.user_id = ? ORDER BY s.created_at DESC`
      )
      .all(requireUserId(userId))
  );
}

function createSavedSearch(userId, name, query) {
  return Number(
    db.prepare('INSERT INTO saved_searches (user_id, name, query) VALUES (?, ?, ?)')
      .run(requireUserId(userId), name, query).lastInsertRowid
  );
}

function listSavedSearches(userId) {
  return db
    .prepare('SELECT * FROM saved_searches WHERE user_id = ? ORDER BY created_at DESC, id DESC')
    .all(requireUserId(userId));
}

function deleteSavedSearch(id, userId) {
  return db.prepare('DELETE FROM saved_searches WHERE id = ? AND user_id = ?').run(id, requireUserId(userId)).changes > 0;
}

// ---------------------------------------------------------------------------
function stats(owner) {
  const l = ownerFilter(owner);
  const i = ownerFilter(owner);
  return db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM listings WHERE 1=1${l.sql}) AS listings,
         (SELECT COUNT(*) FROM listings WHERE status = 'active'${l.sql}) AS active,
         (SELECT COUNT(*) FROM inquiries WHERE handled = 0${i.sql}) AS open_inquiries`
    )
    .get(...l.params, ...l.params, ...i.params);
}

module.exports = {
  db, DATA_DIR, UPLOAD_DIR, PROPERTY_TYPES, SORTS, ALL_USERS,
  // users & sessions
  defaultOwnerId, getUser, getUserByEmail, claimDefaultOwner, upsertGoogleUser, listUsers, setUserRole,
  getSettings, updateSettings, createSession, getSessionUser, deleteSession,
  createOAuthState, consumeOAuthState, purgeExpired,
  // listings
  searchPublicListings, searchOwnedListings, getPublicListing, getOwnedListing,
  featuredListings, similarListings, cities,
  createListing, updateListing, deleteListing, addImages, deleteImage,
  // inquiries
  createInquiry, listInquiries, setInquiryHandled,
  // private lists
  saveListing, unsaveListing, isSaved, listSavedListings,
  createSavedSearch, listSavedSearches, deleteSavedSearch,
  stats,
};
