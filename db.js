'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'realestate.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS listings (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT    NOT NULL,
    deal_type     TEXT    NOT NULL CHECK (deal_type IN ('sale', 'rent')),
    property_type TEXT    NOT NULL,
    status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'sold')),
    price         INTEGER NOT NULL,
    address       TEXT    NOT NULL DEFAULT '',
    city          TEXT    NOT NULL,
    bedrooms      INTEGER NOT NULL DEFAULT 0,
    bathrooms     REAL    NOT NULL DEFAULT 0,
    area_sqft     INTEGER NOT NULL DEFAULT 0,
    year_built    INTEGER,
    description   TEXT    NOT NULL DEFAULT '',
    featured      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS listing_images (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    filename   TEXT    NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS inquiries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL,
    name       TEXT NOT NULL,
    email      TEXT NOT NULL,
    phone      TEXT NOT NULL DEFAULT '',
    message    TEXT NOT NULL,
    handled    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_listings_city   ON listings(city);
  CREATE INDEX IF NOT EXISTS idx_listings_price  ON listings(price);
  CREATE INDEX IF NOT EXISTS idx_images_listing  ON listing_images(listing_id, position);
`);

const PROPERTY_TYPES = ['house', 'apartment', 'condo', 'townhouse', 'land', 'commercial'];
const SORTS = {
  newest: 'l.created_at DESC, l.id DESC',
  price_asc: 'l.price ASC',
  price_desc: 'l.price DESC',
  area_desc: 'l.area_sqft DESC',
};

function withImages(rows) {
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const imgs = db
    .prepare(
      `SELECT * FROM listing_images WHERE listing_id IN (${ids.map(() => '?').join(',')})
       ORDER BY position, id`
    )
    .all(...ids);
  for (const r of rows) r.images = imgs.filter((i) => i.listing_id === r.id);
  return rows;
}

function searchListings(q = {}, { page = 1, perPage = 12, includeInactive = false } = {}) {
  const where = [];
  const params = [];
  if (!includeInactive) where.push("l.status != 'sold'");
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
  const minPrice = parseInt(q.min_price, 10);
  if (Number.isFinite(minPrice)) {
    where.push('l.price >= ?');
    params.push(minPrice);
  }
  const maxPrice = parseInt(q.max_price, 10);
  if (Number.isFinite(maxPrice)) {
    where.push('l.price <= ?');
    params.push(maxPrice);
  }
  const beds = parseInt(q.bedrooms, 10);
  if (Number.isFinite(beds)) {
    where.push('l.bedrooms >= ?');
    params.push(beds);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = SORTS[q.sort] || SORTS.newest;
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM listings l ${whereSql}`).get(...params);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const current = Math.min(Math.max(1, page), pages);
  const rows = db
    .prepare(`SELECT l.* FROM listings l ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, perPage, (current - 1) * perPage);
  return { listings: withImages(rows), total, page: current, pages };
}

function getListing(id) {
  const row = db.prepare('SELECT * FROM listings WHERE id = ?').get(id);
  return row ? withImages([row])[0] : null;
}

function featuredListings(limit = 6) {
  return withImages(
    db
      .prepare(
        `SELECT * FROM listings WHERE status = 'active'
         ORDER BY featured DESC, created_at DESC, id DESC LIMIT ?`
      )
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
      .all(listing.id, listing.city, listing.property_type, listing.deal_type,
        listing.city, listing.price, limit)
  );
}

function cities() {
  return db.prepare('SELECT DISTINCT city FROM listings ORDER BY city').all().map((r) => r.city);
}

const LISTING_FIELDS = [
  'title', 'deal_type', 'property_type', 'status', 'price', 'address', 'city',
  'bedrooms', 'bathrooms', 'area_sqft', 'year_built', 'description', 'featured',
];

function createListing(data) {
  const cols = LISTING_FIELDS.join(', ');
  const marks = LISTING_FIELDS.map(() => '?').join(', ');
  const res = db
    .prepare(`INSERT INTO listings (${cols}) VALUES (${marks})`)
    .run(...LISTING_FIELDS.map((f) => data[f]));
  return Number(res.lastInsertRowid);
}

function updateListing(id, data) {
  const sets = LISTING_FIELDS.map((f) => `${f} = ?`).join(', ');
  db.prepare(`UPDATE listings SET ${sets} WHERE id = ?`).run(...LISTING_FIELDS.map((f) => data[f]), id);
}

function deleteListing(id) {
  const imgs = db.prepare('SELECT filename FROM listing_images WHERE listing_id = ?').all(id);
  db.prepare('DELETE FROM listings WHERE id = ?').run(id);
  return imgs.map((i) => i.filename);
}

function addImages(listingId, filenames) {
  const { maxPos } = db
    .prepare('SELECT COALESCE(MAX(position), -1) AS maxPos FROM listing_images WHERE listing_id = ?')
    .get(listingId);
  const stmt = db.prepare('INSERT INTO listing_images (listing_id, filename, position) VALUES (?, ?, ?)');
  filenames.forEach((f, i) => stmt.run(listingId, f, maxPos + 1 + i));
}

function deleteImage(imageId) {
  const img = db.prepare('SELECT * FROM listing_images WHERE id = ?').get(imageId);
  if (img) db.prepare('DELETE FROM listing_images WHERE id = ?').run(imageId);
  return img;
}

function createInquiry({ listing_id, name, email, phone, message }) {
  db.prepare('INSERT INTO inquiries (listing_id, name, email, phone, message) VALUES (?, ?, ?, ?, ?)')
    .run(listing_id || null, name, email, phone || '', message);
}

function listInquiries() {
  return db
    .prepare(
      `SELECT i.*, l.title AS listing_title FROM inquiries i
       LEFT JOIN listings l ON l.id = i.listing_id ORDER BY i.handled, i.created_at DESC`
    )
    .all();
}

function setInquiryHandled(id, handled) {
  db.prepare('UPDATE inquiries SET handled = ? WHERE id = ?').run(handled ? 1 : 0, id);
}

function stats() {
  return db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM listings) AS listings,
         (SELECT COUNT(*) FROM listings WHERE status = 'active') AS active,
         (SELECT COUNT(*) FROM inquiries WHERE handled = 0) AS open_inquiries`
    )
    .get();
}

module.exports = {
  db, DATA_DIR, UPLOAD_DIR, PROPERTY_TYPES, SORTS,
  searchListings, getListing, featuredListings, similarListings, cities,
  createListing, updateListing, deleteListing, addImages, deleteImage,
  createInquiry, listInquiries, setInquiryHandled, stats,
};
