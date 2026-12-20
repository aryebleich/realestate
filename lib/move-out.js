'use strict';
// Notice to move out. The tenant gives notice in the portal: the date they
// will move out, a forwarding address (used later for the deposit statement)
// and, if they like, why. The lease is marked "notice" and leasing staff are
// told. Staff acknowledge it, which can set the lease end date to the
// move-out date and schedules the move-out inspection, or record that the
// tenant withdrew it, which puts the lease back as it was.
// How much notice is required, and whether a tenant leaving before the lease
// ends still owes rent, depend on the lease and on state and city law (needs
// attorney review): the pages show the days of notice given and say so.

const { db } = require('../db');
const R = require('./resources');
const notify = require('./notify');

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
const REASONS = { buying: 'Buying a home', relocating: 'Moving away', more_space: 'Need more space', less_space: 'Need less space', cost: 'Cost', condition: 'Condition of the home', other: 'Other' };
const LEGAL_NOTE = 'How much notice is required, and whether moving out before the lease ends means rent is still owed, depend on your lease and on state and city law (needs attorney review).';

const lease = (id) => db.prepare(`SELECT l.*, u.unit_number, u.property_id, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id
  JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(id);
const isTenant = (userId, leaseId) => Boolean(db.prepare(`SELECT 1 FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? AND r.user_id = ? AND lr.role IN ('primary', 'co_tenant')`).get(leaseId, userId));
const openFor = (leaseId) => db.prepare("SELECT * FROM move_out_notices WHERE lease_id = ? AND status IN ('received', 'acknowledged') ORDER BY id DESC").get(leaseId) || null;
const get = (id) => db.prepare('SELECT * FROM move_out_notices WHERE id = ?').get(id);

/** Leasing staff at the property (admins when there are none). */
function staffTo(propertyId) {
  const ids = db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(propertyId).map((r) => r.user_id)
    .filter((uid) => { const u = db.prepare('SELECT * FROM users WHERE id = ?').get(uid); return u && R.manages(R.accessFor(u), propertyId, 'leasing'); });
  return ids.length ? ids : db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
}

/** Facts for a notice: days of notice given, and whether it is before the lease ends. */
function facts(n, l = lease(n.lease_id)) {
  return { days: daysBetween(n.given_on, n.move_out_on), early: Boolean(l.end_date && n.move_out_on < l.end_date), leaseEnd: l.end_date };
}

function validate(l, { move_out_on, forwarding_address, reason }) {
  if (!l) throw bad('Lease not found.');
  if (!['active', 'notice'].includes(l.status)) throw bad('Notice can be given on a current lease only.');
  if (openFor(l.id)) throw bad('Notice was already given for this lease.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(move_out_on || ''))) throw bad('Move-out date: choose a date.');
  if (move_out_on < today()) throw bad('Move-out date: must be today or later.');
  if (move_out_on <= l.start_date) throw bad('Move-out date: must be after the lease starts.');
  if (!String(forwarding_address || '').trim()) throw bad('Forwarding address: where should we send your deposit statement?');
  if (reason && !REASONS[reason]) throw bad('Reason: choose one from the list.');
}

/** The tenant gives notice in the portal. */
function give(userId, leaseId, body) {
  if (!isTenant(userId, leaseId)) return null;
  const l = lease(leaseId);
  validate(l, body);
  const { id } = db.prepare(`INSERT INTO move_out_notices (lease_id, given_on, move_out_on, forwarding_address, reason, note, lease_status_before, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(leaseId, today(), body.move_out_on, String(body.forwarding_address).trim().slice(0, 1000), body.reason || null,
    String(body.note || '').trim().slice(0, 2000) || null, l.status, userId);
  db.prepare("UPDATE leases SET status = 'notice', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(leaseId);
  const n = get(id);
  const f = facts(n, l);
  const who = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId)?.display_name || 'The tenant';
  for (const uid of staffTo(l.property_id)) {
    notify.notify(uid, {
      kind: 'move_out_notice', title: `Notice to move out: ${l.property_name} unit ${l.unit_number}`,
      body: `${who} plans to move out on ${n.move_out_on} (${f.days} days' notice${f.early ? `, before the lease ends on ${f.leaseEnd}` : ''}).${n.reason ? `\nReason: ${REASONS[n.reason]}` : ''}`,
      link: `/app/move_out_notices/${id}`, dedupeKey: `moveout:${id}`, email: true,
    });
  }
  return n;
}

/** The tenant withdraws their own notice before staff acknowledge it. */
function tenantWithdraw(userId, id) {
  const n = get(id);
  if (!n || !isTenant(userId, n.lease_id)) return null;
  if (n.status !== 'received') throw bad('The office already confirmed your notice. Message them to change it.');
  return withdraw(null, id, { byTenant: true });
}

/**
 * Staff acknowledge: optionally set the lease end date to the move-out date,
 * and schedule the move-out inspection on that date (if none is scheduled).
 */
function acknowledge(ax, id, { set_end_date = false, staff_note = '' } = {}) {
  const n = get(id); if (!n) return null;
  if (n.status !== 'received') throw bad('Only a new notice can be acknowledged.');
  const l = lease(n.lease_id);
  if (!R.manages(ax, l.property_id, 'leasing')) throw Object.assign(new Error('You cannot change leases at this property.'), { status: 403 });
  db.prepare("UPDATE move_out_notices SET status = 'acknowledged', acknowledged_at = datetime('now'), acknowledged_by = ?, staff_note = ?, updated_at = datetime('now') WHERE id = ?")
    .run(ax.userId, String(staff_note || '').trim().slice(0, 2000) || null, id);
  if (set_end_date && l.end_date !== n.move_out_on) R.update(ax, 'leases', l.id, { end_date: n.move_out_on });
  const has = db.prepare("SELECT 1 FROM inspections WHERE unit_id = ? AND kind = 'move_out' AND status != 'cancelled' AND scheduled_on >= ?").get(l.unit_id, n.given_on);
  if (!has) R.create(ax, 'inspections', { property_id: l.property_id, unit_id: l.unit_id, kind: 'move_out', scheduled_on: n.move_out_on });
  const tenants = db.prepare(`SELECT r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? AND lr.role IN ('primary', 'co_tenant') AND r.user_id IS NOT NULL`).all(l.id);
  for (const t of tenants) notify.notify(t.user_id, { kind: 'move_out_ack', title: 'We received your notice to move out', body: `Move-out date: ${n.move_out_on}. We will schedule a move-out inspection and send your deposit statement to the forwarding address you gave.${staff_note ? `\n${String(staff_note).slice(0, 500)}` : ''}`, link: '/app/portal#move-out', dedupeKey: `moveout:${id}:ack`, email: true });
  return get(id);
}

/** The notice is withdrawn: the lease goes back to the status it had. */
function withdraw(ax, id, { byTenant = false } = {}) {
  const n = get(id); if (!n) return null;
  if (n.status === 'withdrawn') return n;
  const l = lease(n.lease_id);
  if (!byTenant && !R.manages(ax, l.property_id, 'leasing')) throw Object.assign(new Error('You cannot change leases at this property.'), { status: 403 });
  db.prepare("UPDATE move_out_notices SET status = 'withdrawn', updated_at = datetime('now') WHERE id = ?").run(id);
  if (n.lease_status_before === 'active') db.prepare("UPDATE leases SET status = 'active', updated_at = datetime('now') WHERE id = ? AND status = 'notice'").run(l.id);
  if (byTenant) for (const uid of staffTo(l.property_id)) notify.notify(uid, { kind: 'move_out_notice', title: `Notice withdrawn: ${l.property_name} unit ${l.unit_number}`, body: 'The tenant withdrew their notice to move out.', link: `/app/move_out_notices/${id}`, dedupeKey: `moveout:${id}:withdrawn` });
  return get(id);
}

/** Portal: the resident's current leases, each with its open notice (if any). */
function forResident(userId) {
  return db.prepare(`SELECT l.id FROM leases l JOIN lease_residents lr ON lr.lease_id = l.id JOIN residents r ON r.id = lr.resident_id
    WHERE r.user_id = ? AND lr.role IN ('primary', 'co_tenant') AND l.status IN ('active', 'notice') ORDER BY l.start_date`).all(userId)
    .map((x) => { const l = lease(x.id); const n = openFor(l.id); return { lease: l, notice: n, facts: n ? facts(n, l) : null }; });
}

/** Rules for staff recording a notice by hand (the generic form). */
function rules(d, row) {
  const errors = [];
  if (row) return errors;
  const l = d.lease_id ? lease(d.lease_id) : null;
  if (l && !['active', 'notice'].includes(l.status)) errors.push('lease: notice can be given on a current lease only.');
  if (l && openFor(l.id)) errors.push('lease: notice was already given for this lease.');
  if (l && d.move_out_on && d.move_out_on <= l.start_date) errors.push('move-out date: must be after the lease starts.');
  return errors;
}

module.exports = { REASONS, LEGAL_NOTE, give, tenantWithdraw, acknowledge, withdraw, forResident, openFor, facts, rules, get };
