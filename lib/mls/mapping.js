'use strict';
// Turns a raw MLS record into our normalized listing, using the board's
// field-mapping config. A mapping entry is either a source field name, an
// array of alternatives (first non-empty wins), or an operator object:
//   { "join": [fields...] }     fields joined with spaces
//   { "sum": [entries...] }     numeric sum (entries may themselves be operators)
//   { "half": field }           field / 2 (half baths)
//   { "acresToSqft": field }    acres to square feet

const { MlsSchemaError } = require('./http');

const empty = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function resolve(raw, spec) {
  if (spec === null || spec === undefined) return null;
  if (typeof spec === 'string') return empty(raw[spec]) ? null : raw[spec];
  if (Array.isArray(spec)) {
    for (const alt of spec) {
      const v = resolve(raw, alt);
      if (!empty(v)) return v;
    }
    return null;
  }
  if (spec.join) {
    const parts = spec.join.map((f) => resolve(raw, f)).filter((v) => !empty(v)).map(String);
    return parts.length ? parts.join(' ') : null;
  }
  if (spec.sum) {
    const nums = spec.sum.map((f) => num(resolve(raw, f))).filter((v) => v !== null);
    return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
  }
  if (spec.half) { const v = num(resolve(raw, spec.half)); return v === null ? null : v / 2; }
  if (spec.acresToSqft) { const v = num(resolve(raw, spec.acresToSqft)); return v === null ? null : Math.round(v * 43560); }
  return null;
}

function num(v) {
  if (empty(v)) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
const int = (v) => { const n = num(v); return n === null ? null : Math.round(n); };
const cents = (v) => { const n = num(v); return n === null || n < 0 ? null : Math.round(n * 100); };
const text = (v, max = 500) => (empty(v) ? null : String(v).trim().slice(0, max));
const bool = (v, d = 1) => {
  if (empty(v)) return d;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return /^(true|y|yes|1)$/i.test(String(v)) ? 1 : 0;
};
const url = (v) => { const s = text(v, 2000); return s && /^https:\/\//i.test(s) ? s : null; };

/** ISO timestamp, second precision, UTC: 2024-05-01T10:00:00Z. Null if unreadable. */
function isoTs(v) {
  if (empty(v)) return null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
}
function isoDate(v) {
  if (empty(v)) return null;
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null;
}

function normalizeStatus(board, mlsStatus) {
  if (empty(mlsStatus)) return 'unknown';
  const s = String(mlsStatus).trim();
  if (board.statusMap[s]) return board.statusMap[s];
  const lower = s.toLowerCase();
  for (const [k, v] of Object.entries(board.statusMap)) if (k.toLowerCase() === lower) return v;
  return 'unknown';
}

function isDeleted(board, raw) {
  const st = resolve(raw, board.fields.mls_status);
  return !empty(st) && board.deletedStatuses.some((d) => d.toLowerCase() === String(st).trim().toLowerCase());
}

/**
 * Maps one record. Throws MlsSchemaError if the record lacks the key or
 * timestamp the sync depends on.
 */
function mapListing(board, raw, { today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!raw || typeof raw !== 'object') throw new MlsSchemaError('record is not an object');
  const f = board.fields;
  const listingKey = text(raw[board.keyField], 200);
  const modTs = isoTs(raw[board.timestampField]);
  if (!listingKey) throw new MlsSchemaError(`record has no ${board.keyField}`);
  if (!modTs) throw new MlsSchemaError(`record ${listingKey} has no readable ${board.timestampField}`);

  const mlsStatus = text(resolve(raw, f.mls_status), 60);
  const status = normalizeStatus(board, mlsStatus);
  const rawType = text(resolve(raw, f.property_type), 60);
  const listDate = isoDate(resolve(raw, f.list_date));
  const closeDate = isoDate(resolve(raw, f.close_date));
  let dom = int(resolve(raw, f.days_on_market));
  if (dom === null && listDate) {
    const end = status === 'sold' && closeDate ? closeDate : today;
    dom = Math.max(0, Math.round((Date.parse(end) - Date.parse(listDate)) / 86400000));
  }
  const lat = num(resolve(raw, f.latitude));
  const lng = num(resolve(raw, f.longitude));

  return {
    listing_key: listingKey,
    listing_id: text(resolve(raw, f.listing_id), 60),
    status,
    mls_status: mlsStatus,
    list_price_cents: cents(resolve(raw, f.list_price)),
    original_list_price_cents: cents(resolve(raw, f.original_list_price)),
    close_price_cents: cents(resolve(raw, f.close_price)),
    property_type: (rawType && board.propertyTypeMap[rawType]) || (rawType ? rawType.toLowerCase().replace(/[^a-z0-9]+/g, '_') : null),
    property_subtype: text(resolve(raw, f.property_subtype), 100),
    bedrooms: int(resolve(raw, f.bedrooms)),
    bathrooms: num(resolve(raw, f.bathrooms)),
    living_area_sqft: int(resolve(raw, f.living_area_sqft)),
    lot_size_sqft: int(resolve(raw, f.lot_size_sqft)),
    year_built: int(resolve(raw, f.year_built)),
    address: text(resolve(raw, f.address), 300),
    unit_number: text(resolve(raw, f.unit_number), 30),
    city: text(resolve(raw, f.city), 100),
    state: text(resolve(raw, f.state), 50),
    postal_code: text(resolve(raw, f.postal_code), 20),
    latitude: lat !== null && Math.abs(lat) <= 90 ? lat : null,
    longitude: lng !== null && Math.abs(lng) <= 180 ? lng : null,
    remarks: text(resolve(raw, f.remarks), 20000),
    virtual_tour_url: url(resolve(raw, f.virtual_tour_url)),
    list_agent_name: text(resolve(raw, f.list_agent_name), 200),
    list_office_name: text(resolve(raw, f.list_office_name), 200),
    list_date: listDate,
    close_date: closeDate,
    days_on_market: dom,
    idx_display: bool(resolve(raw, f.idx_display), 1),
    address_display: bool(resolve(raw, f.address_display), 1),
    modification_ts: modTs,
    photos_ts: isoTs(resolve(raw, f.photos_ts)),
  };
}

/** Media records -> [{ media_key, position, source_url, caption, modified_ts }]. */
function mapMedia(board, rawMedia) {
  const m = board.media;
  const out = [];
  for (const r of Array.isArray(rawMedia) ? rawMedia : []) {
    const category = resolve(r, m.category);
    if (m.onlyCategories && !m.onlyCategories.includes(empty(category) ? null : category)) continue;
    const key = text(resolve(r, m.key), 200);
    const src = text(resolve(r, m.url), 2000);
    if (!key || !src || !/^https?:\/\//i.test(src)) continue;
    out.push({ media_key: key, position: int(resolve(r, m.order)) ?? out.length, source_url: src, caption: text(resolve(r, m.caption), 300), modified_ts: isoTs(resolve(r, m.modified)) });
  }
  out.sort((a, b) => a.position - b.position);
  return out.slice(0, board.photos.maxPerListing);
}

function mapOpenHouse(board, r) {
  const o = board.openHouse;
  const key = text(resolve(r, o.key), 200);
  const starts = isoTs(resolve(r, o.start));
  if (!key || !starts) return null;
  return { listing_key: text(resolve(r, o.listingKey), 200), open_house_key: key, starts_at: starts, ends_at: isoTs(resolve(r, o.end)), remarks: text(resolve(r, o.remarks), 1000) };
}

module.exports = { mapListing, mapMedia, mapOpenHouse, isDeleted, normalizeStatus, resolve, isoTs };
