'use strict';
// Lease renewals: a renewal offer (new dates and rent) is drafted on a
// current lease, sent to the tenant, and answered. Accepting makes the new
// lease as a draft with the same people and terms, ready for e-signature, and
// ends the current lease the day before the new one starts. Declining marks
// the current lease as moving out (notice). Offers past their "good until"
// date expire. Rules on rent-increase notice periods and rent caps depend on
// state and city law (needs attorney review), so the page says so rather
// than checking them.

const { db } = require('../db');
const R = require('./resources');
const notify = require('./notify');

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const addMonths = (d, n) => { const x = new Date(`${d}T00:00:00Z`); const day = x.getUTCDate(); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + n); const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate(); x.setUTCDate(Math.min(day, last)); return x.toISOString().slice(0, 10); };
const lease = (id) => db.prepare('SELECT l.*, u.unit_number, u.property_id, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE l.id = ?').get(id);

/** Checks for the resource (create and edit). */
function rules(d, row) {
  const errors = [];
  const l = d.lease_id ? lease(d.lease_id) : null;
  if (!row && l && !['active', 'notice'].includes(l.status)) errors.push('current lease: renewals are offered on active leases.');
  if (d.end_date && d.start_date && d.end_date < d.start_date) errors.push('new lease ends: must be on or after the start.');
  if (l && d.start_date && d.start_date <= l.start_date) errors.push('new lease starts: must be after the current lease starts.');
  if (!row && l && db.prepare("SELECT 1 FROM lease_renewals WHERE lease_id = ? AND status IN ('draft', 'offered')").get(l.id)) errors.push('current lease: already has an open renewal offer. Open it from the lease.');
  return errors;
}

/** Suggested terms for a new offer: from the day after the current end, 12 months, same rent. */
function suggest(leaseRow) {
  const start = leaseRow.end_date ? addDays(leaseRow.end_date, 1) : addMonths(today(), 1).slice(0, 8) + '01';
  return { start_date: start, end_date: addDays(addMonths(start, 12), -1), rent_cents: leaseRow.rent_cents, offer_expires_on: addDays(today(), 30) };
}

function load(ax, id) {
  const r = R.get(ax, 'lease_renewals', id);
  if (!r) return null;
  return { r, l: lease(r.lease_id) };
}
const mustManage = (ax, l) => { if (!R.manages(ax, l.property_id, 'leasing')) throw Object.assign(new Error('You cannot change renewals at this property.'), { status: 403 }); };
const tenants = (leaseId) => db.prepare(`SELECT r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? AND lr.role IN ('primary', 'co_tenant') AND r.user_id IS NOT NULL`).all(leaseId).map((x) => x.user_id);
const usd = (c) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Sends a draft offer to the tenants (notification and email). */
function send(ax, id) {
  const f = load(ax, id); if (!f) return null;
  mustManage(ax, f.l);
  if (f.r.status !== 'draft') throw bad('Only a draft offer can be sent.');
  if (f.r.offer_expires_on && f.r.offer_expires_on < today()) throw bad('The "offer good until" date has passed. Change it first.');
  if (!['active', 'notice'].includes(f.l.status)) throw bad('The current lease is no longer active.');
  db.prepare("UPDATE lease_renewals SET status = 'offered', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(id);
  const body = [`${f.l.property_name}, unit ${f.l.unit_number}`, `New lease: ${f.r.start_date} to ${f.r.end_date || 'month-to-month'}`, `Monthly rent: ${usd(f.r.rent_cents)} (now ${usd(f.l.rent_cents)})`,
    f.r.offer_expires_on ? `Offer good until ${f.r.offer_expires_on}` : '', f.r.message || ''].filter(Boolean).join('\n');
  for (const uid of tenants(f.l.id)) notify.notify(uid, { kind: 'renewal_offer', title: 'Your lease renewal offer', body, link: '/app/portal', dedupeKey: `renewal:${id}:sent`, email: true });
  return db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id);
}

/**
 * Records the tenant's yes: the new lease is made (draft, same people and
 * terms, new dates and rent) and the current lease ends the day before.
 */
function accept(ax, id, { note = '' } = {}) {
  const f = load(ax, id); if (!f) return null;
  mustManage(ax, f.l);
  return doAccept(ax, f, note);
}

function doAccept(ax, f, note) {
  const id = f.r.id;
  if (!['draft', 'offered'].includes(f.r.status)) throw bad('This offer was already answered.');
  if (!['active', 'notice'].includes(f.l.status)) throw bad('The current lease is no longer active.');
  db.exec('SAVEPOINT renewal_accept');
  try {
    const old = f.l;
    const fresh = R.create(ax, 'leases', {
      unit_id: old.unit_id, status: 'draft', start_date: f.r.start_date, end_date: f.r.end_date, rent_cents: f.r.rent_cents,
      deposit_cents: old.deposit_cents || 0, rent_due_day: old.rent_due_day || 1, lease_type: old.lease_type || null,
      rentable_sqft: old.rentable_sqft ?? null, pro_rata_share_pct: old.pro_rata_share_pct ?? null,
      notes: `Renewal of lease #${old.id} (offer #${id}). The security deposit carries over; it is not charged again.`,
    });
    db.prepare(`INSERT INTO lease_residents (lease_id, resident_id, role) SELECT ?, resident_id, role FROM lease_residents WHERE lease_id = ?`).run(fresh.id, old.id);
    const endOld = addDays(f.r.start_date, -1);
    if (!old.end_date || old.end_date > endOld) R.update(ax, 'leases', old.id, { end_date: endOld });
    db.prepare(`UPDATE lease_renewals SET status = 'accepted', responded_at = datetime('now'), response_note = ?, new_lease_id = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(String(note || '').slice(0, 2000) || null, fresh.id, id);
    db.exec('RELEASE renewal_accept');
    return { renewal: db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id), lease: fresh };
  } catch (e) {
    db.exec('ROLLBACK TO renewal_accept'); db.exec('RELEASE renewal_accept');
    throw e;
  }
}

/** Records the tenant's no: the current lease is marked as moving out at its end. */
function decline(ax, id, { note = '' } = {}) {
  const f = load(ax, id); if (!f) return null;
  mustManage(ax, f.l);
  return doDecline(ax, f, note);
}

function doDecline(ax, f, note) {
  const id = f.r.id;
  if (!['draft', 'offered'].includes(f.r.status)) throw bad('This offer was already answered.');
  db.prepare(`UPDATE lease_renewals SET status = 'declined', responded_at = datetime('now'), response_note = ?, updated_at = datetime('now') WHERE id = ?`).run(String(note || '').slice(0, 2000) || null, id);
  if (f.l.status === 'active' && f.l.end_date) R.update(ax, 'leases', f.l.id, { status: 'notice' });
  return db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id);
}

function withdraw(ax, id) {
  const f = load(ax, id); if (!f) return null;
  mustManage(ax, f.l);
  if (!['draft', 'offered'].includes(f.r.status)) throw bad('Only an open offer can be withdrawn.');
  db.prepare("UPDATE lease_renewals SET status = 'withdrawn', updated_at = datetime('now') WHERE id = ?").run(id);
  return db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id);
}

/** Sent, unexpired offers on the leases a resident user is a tenant on (for the portal). */
function openForResident(userId) {
  return db.prepare(`SELECT lr2.* FROM lease_renewals lr2 WHERE lr2.status = 'offered' AND (lr2.offer_expires_on IS NULL OR lr2.offer_expires_on >= ?)
    AND lr2.lease_id IN (SELECT x.lease_id FROM lease_residents x JOIN residents r ON r.id = x.resident_id WHERE r.user_id = ? AND x.role IN ('primary', 'co_tenant'))
    ORDER BY lr2.id`).all(today(), userId);
}

/**
 * The tenant answers in the portal. Only a primary tenant or co-tenant on the
 * lease can answer a sent offer that has not expired. Accepting makes the new
 * lease (recorded as the tenant's action) and sends it for e-signature in the
 * name of the staff member who made the offer; if that cannot be done (for
 * example no email address on file), the new lease stays a draft and staff are
 * told. Staff who made the offer are notified either way.
 * Returns { renewal, lease?, links? } or null when the offer is not theirs.
 */
function tenantAnswer(userId, id, act, { note = '', siteName = '' } = {}) {
  const r = db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id);
  if (!r || !tenants(r.lease_id).includes(userId)) return null;
  if (r.status !== 'offered') throw bad('This offer is no longer open.');
  if (r.offer_expires_on && r.offer_expires_on < today()) throw bad('This offer has expired. Ask your property manager for a new one.');
  const f = { r, l: lease(r.lease_id) };
  const actor = { isAdmin: true, roles: new Set(), userId, staff: null, has: () => true, level: () => 'edit' };
  const who = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId)?.display_name || 'The tenant';
  const place = `${f.l.property_name}, unit ${f.l.unit_number}`;
  const staffTo = [r.created_by].filter(Boolean);
  if (act === 'decline') {
    const renewal = doDecline(actor, f, note);
    for (const uid of staffTo) notify.notify(uid, { kind: 'renewal_answer', title: `Renewal declined: ${place}`, body: `${who} declined the renewal offer.${note ? `\n${String(note).slice(0, 500)}` : ''}\nThe current lease is now marked as moving out.`, link: `/app/lease_renewals/${id}`, dedupeKey: `renewal:${id}:answer`, email: true });
    return { renewal };
  }
  if (act !== 'accept') throw bad('Unknown answer.');
  const out = doAccept(actor, f, note);
  let links = null;
  const creator = r.created_by && db.prepare('SELECT id FROM users WHERE id = ?').get(r.created_by);
  if (creator) {
    try { links = require('./leasing').requestSignatures(out.lease.id, { isAdmin: true, roles: new Set(), userId: creator.id, staff: null, has: () => true, level: () => 'edit' }, { siteName }).links; } catch { links = null; }
  }
  const signing = links ? 'The new lease was sent to everyone on it for e-signature.' : 'The new lease is a draft: send it for signatures from the lease page.';
  for (const uid of staffTo) notify.notify(uid, { kind: 'renewal_answer', title: `Renewal accepted: ${place}`, body: `${who} accepted the renewal offer.${note ? `\n${String(note).slice(0, 500)}` : ''}\n${signing}`, link: `/app/leases/${out.lease.id}`, dedupeKey: `renewal:${id}:answer`, email: true });
  return { ...out, renewal: db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(id), links };
}

/** Nightly: offers past their "good until" date expire. */
function expire(on = today()) {
  return db.prepare("UPDATE lease_renewals SET status = 'expired', updated_at = datetime('now') WHERE status = 'offered' AND offer_expires_on IS NOT NULL AND offer_expires_on < ?").run(on).changes;
}

/** Renewal offers of a lease, newest first. */
const forLease = (leaseId) => db.prepare('SELECT * FROM lease_renewals WHERE lease_id = ? ORDER BY id DESC').all(leaseId);

module.exports = { rules, suggest, send, accept, decline, withdraw, expire, forLease, openForResident, tenantAnswer, addMonths };
