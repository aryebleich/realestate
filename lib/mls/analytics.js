'use strict';
// Market analytics and comparable sales from MLS data. Internal use (signed-in
// staff and the API); figures are aggregates over the listings we hold.

const { db } = require('../../db');

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

const daysAgo = (n, now = new Date()) => new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);

function areaWhere({ city, postal_code: postal, property_type: type } = {}) {
  const where = [];
  const params = [];
  if (city) { where.push('city = ? COLLATE NOCASE'); params.push(String(city).slice(0, 100)); }
  if (postal) { where.push('postal_code = ?'); params.push(String(postal).slice(0, 20)); }
  if (type) { where.push('property_type = ?'); params.push(String(type).slice(0, 60)); }
  return { sql: where.length ? where.join(' AND ') : '1 = 1', params };
}

/**
 * Market figures for an area: median sale price, active inventory, months of
 * supply, median days on market and median price per square foot.
 * `months` is the look-back window for sales (default 6).
 */
function market(query = {}, { now = new Date() } = {}) {
  const months = Math.min(36, Math.max(1, parseInt(query.months, 10) || 6));
  const area = areaWhere(query);
  const since = daysAgo(Math.round(months * 30.4375), now);
  const sold = db.prepare(`SELECT close_price_cents, list_price_cents, living_area_sqft, days_on_market FROM mls_listings
      WHERE ${area.sql} AND status = 'sold' AND close_date >= ?`).all(...area.params, since);
  const active = db.prepare(`SELECT list_price_cents, days_on_market FROM mls_listings
      WHERE ${area.sql} AND status IN ('active', 'coming_soon')`).all(...area.params);
  const pending = db.prepare(`SELECT COUNT(*) AS n FROM mls_listings WHERE ${area.sql} AND status IN ('pending', 'under_contract')`).get(...area.params).n;
  const soldPerMonth = sold.length / months;
  const price = (r) => r.close_price_cents ?? r.list_price_cents;
  return {
    area: { city: query.city || null, postal_code: query.postal_code || null, property_type: query.property_type || null },
    window_months: months,
    sold_count: sold.length,
    active_count: active.length,
    pending_count: pending,
    median_sale_price: centsToDollars(median(sold.map(price))),
    median_list_price: centsToDollars(median(active.map((r) => r.list_price_cents))),
    median_days_on_market: median(sold.map((r) => r.days_on_market)),
    median_price_per_sqft: round2(median(sold.filter((r) => r.living_area_sqft > 0 && price(r) !== null).map((r) => price(r) / 100 / r.living_area_sqft))),
    sale_to_list_ratio: round4(median(sold.filter((r) => r.close_price_cents && r.list_price_cents).map((r) => r.close_price_cents / r.list_price_cents))),
    months_of_supply: soldPerMonth > 0 ? round2(active.length / soldPerMonth) : null,
  };
}

/**
 * Comparable sales (or leases, with mode=rent) for a subject property.
 * Similar = same area and type, bedrooms within 1, size within 25%, closed in
 * the last 12 months (rentals: also active rentals). Returns up to 10 comps
 * and the derived estimate.
 */
function comps(subject = {}, { now = new Date() } = {}) {
  const rent = subject.mode === 'rent';
  const area = areaWhere({ city: subject.city, postal_code: subject.postal_code, property_type: rent ? 'rental' : subject.property_type });
  const where = [area.sql];
  const params = [...area.params];
  const beds = parseInt(subject.beds, 10);
  const sqft = parseInt(subject.sqft, 10);
  if (Number.isFinite(beds)) { where.push('bedrooms BETWEEN ? AND ?'); params.push(beds - 1, beds + 1); }
  if (Number.isFinite(sqft) && sqft > 0) { where.push('living_area_sqft BETWEEN ? AND ?'); params.push(Math.round(sqft * 0.75), Math.round(sqft * 1.25)); }
  const statusSql = rent ? "((status = 'sold' AND close_date >= ?) OR status = 'active')" : "status = 'sold' AND close_date >= ?";
  params.push(daysAgo(365, now));
  const rows = db.prepare(`SELECT id, listing_id, status, address, address_display, city, postal_code, bedrooms, bathrooms, living_area_sqft,
      list_price_cents, close_price_cents, close_date, days_on_market FROM mls_listings
      WHERE ${where.join(' AND ')} AND ${statusSql}`).all(...params);
  const price = (r) => (r.status === 'sold' ? r.close_price_cents : r.list_price_cents);
  const ranked = rows.filter((r) => price(r) !== null)
    .map((r) => ({ ...r, price_cents: price(r), distance: (Number.isFinite(sqft) && r.living_area_sqft ? Math.abs(r.living_area_sqft - sqft) / sqft : 0) + (Number.isFinite(beds) && r.bedrooms !== null ? Math.abs(r.bedrooms - beds) * 0.1 : 0) }))
    .sort((a, b) => a.distance - b.distance || String(b.close_date || '').localeCompare(String(a.close_date || '')))
    .slice(0, 10);
  const ppsf = median(ranked.filter((r) => r.living_area_sqft > 0).map((r) => r.price_cents / 100 / r.living_area_sqft));
  const med = median(ranked.map((r) => r.price_cents / 100));
  return {
    mode: rent ? 'rent' : 'sale',
    count: ranked.length,
    median_price: med === null ? null : Math.round(med),
    median_price_per_sqft: round2(ppsf),
    estimate: ppsf !== null && Number.isFinite(sqft) && sqft > 0 ? Math.round(ppsf * sqft) : (med === null ? null : Math.round(med)),
    comps: ranked.map(({ distance, address_display: show, address, ...r }) => ({ ...r, address: show ? address : null })),
  };
}

const centsToDollars = (c) => (c === null ? null : Math.round(c / 100));
const round2 = (v) => (v === null ? null : Math.round(v * 100) / 100);
const round4 = (v) => (v === null ? null : Math.round(v * 10000) / 10000);

module.exports = { market, comps, median };
