'use strict';
// Move-in checklist for a lease. Part of it is read from records, so it can
// never drift from what really happened:
//   - the lease is signed by everyone;
//   - the tenants have portal accounts;
//   - the deposit is billed and everything due by the move-in date is paid;
//   - renters insurance is on file;
//   - the move-in inspection is done and signed by the tenant.
// The rest staff record by hand: keys and access handed over, meter
// readings, utilities in the tenant's name, welcome information.
// "Mark moved in" records the date and marks the unit occupied. Tenants see
// the items that are theirs in the portal, with a link to do each one.
// Whether renters insurance can be required, and what must be handed over at
// move-in (for example disclosures), depends on state and city law (needs
// attorney review).

const { db } = require('../db');
const accounting = require('./accounting');
const notify = require('./notify');

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const usd = (c) => `$${((c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const LEGAL_NOTE = 'Whether renters insurance can be required, and which notices and disclosures must be given at move-in, depend on state and city law (needs attorney review).';
const COUNTS = ['keys_count', 'fobs_count', 'mailbox_keys', 'remotes_count'];
const TEXTS = ['access_notes', 'electric_reading', 'gas_reading', 'water_reading', 'utilities_notes'];
const DATES = ['keys_handed_on', 'meter_read_on'];

const row = (leaseId) => db.prepare('SELECT * FROM lease_move_ins WHERE lease_id = ?').get(leaseId) || null;
const tenants = (leaseId) => db.prepare(`SELECT r.id, r.first_name, r.last_name, r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? AND lr.role IN ('primary', 'co_tenant') ORDER BY lr.role = 'primary' DESC, r.id`).all(leaseId);

/** The move-in inspection for this lease: same unit, within 30 days of the start date. */
function moveInInspection(lease) {
  return db.prepare(`SELECT * FROM inspections WHERE unit_id = ? AND kind = 'move_in' AND status != 'cancelled'
    AND scheduled_on BETWEEN ? AND ? ORDER BY scheduled_on DESC, id DESC LIMIT 1`).get(lease.unit_id, addDays(lease.start_date, -30), addDays(lease.start_date, 30)) || null;
}

/** The whole checklist: each item with done, a short detail, who acts, and where to do it. */
function check(leaseId) {
  const lease = db.prepare('SELECT * FROM leases WHERE id = ?').get(leaseId);
  if (!lease) return null;
  const ctx = accounting.leaseContext(leaseId);
  const r = row(leaseId);
  const items = [];
  const add = (key, label, who, done, detail, action = null) => items.push({ key, label, who, done: Boolean(done), detail, action });

  // 1. Signed
  const sig = require('./leasing').signatureStatus('lease', leaseId);
  const signedStatus = ['active', 'notice', 'ended'].includes(lease.status);
  const signedCount = sig ? sig.signers.filter((s) => s.signed_at).length : 0;
  add('signed', 'Lease signed by everyone', 'staff', signedStatus,
    signedStatus ? 'Signed' : lease.status === 'pending_signature' && sig ? `${signedCount} of ${sig.signers.length} signed` : 'Not sent for signatures yet',
    signedStatus ? null : { href: `/app/leases/${leaseId}`, label: lease.status === 'pending_signature' ? 'See who still has to sign' : 'Send for e-signature' });

  // 2. Tenants with portal accounts
  const ts = tenants(leaseId);
  const withAccount = ts.filter((t) => t.user_id).length;
  add('portal', 'Tenants can sign in to the portal', 'staff', ts.length > 0 && withAccount === ts.length,
    ts.length ? `${withAccount} of ${ts.length} tenant${ts.length === 1 ? ' has' : 's have'} an account` : 'No tenants on the lease yet',
    ts.length && withAccount === ts.length ? null : { href: `/app/leases/${leaseId}`, label: ts.length ? 'Invite them from the tenant record' : 'Add the tenants' });

  // 3. Money due by move-in
  const by = lease.start_date > today() ? lease.start_date : today();
  const depositBilled = !(lease.deposit_cents > 0) || Boolean(db.prepare("SELECT 1 FROM charges WHERE lease_id = ? AND kind = 'deposit' AND status != 'void'").get(leaseId));
  const due = accounting.openCharges(leaseId).filter((c) => c.due_date <= by && c.remaining_cents > 0).reduce((s, c) => s + c.remaining_cents, 0);
  const anyCharge = Boolean(db.prepare("SELECT 1 FROM charges WHERE lease_id = ? AND status != 'void'").get(leaseId));
  add('money', 'Deposit and first payment paid', 'tenant', depositBilled && anyCharge && due === 0,
    !depositBilled ? `The deposit of ${usd(lease.deposit_cents)} is not billed yet` : !anyCharge ? 'Nothing billed yet' : due > 0 ? `${usd(due)} still due by move-in` : 'Paid',
    !depositBilled || !anyCharge ? { href: `/app/leases/${leaseId}/ledger`, label: 'Open the ledger', staffOnly: true } : due > 0 ? { href: '/app/portal', label: 'Pay in the portal', tenantHref: true } : null);

  // 4. Renters insurance
  const pol = db.prepare('SELECT * FROM insurance_policies WHERE lease_id = ? AND expires_on >= ? ORDER BY expires_on DESC LIMIT 1').get(leaseId, by);
  add('insurance', 'Renters insurance on file', 'tenant', Boolean(pol), pol ? `${pol.carrier} until ${pol.expires_on}` : 'No current policy',
    pol ? null : { href: `/app/insurance_policies/new?lease_id=${leaseId}`, label: 'Add a policy' });

  // 5. Move-in inspection, done and signed by the tenant
  const insp = moveInInspection(lease);
  const inspDone = insp && insp.status === 'completed';
  add('inspection', 'Move-in inspection done and signed by the tenant', inspDone && !insp.tenant_signed_at ? 'tenant' : 'staff', inspDone && insp.tenant_signed_at,
    !insp ? 'Not scheduled' : !inspDone ? `Scheduled ${insp.scheduled_on}` : insp.tenant_signed_at ? `Signed by ${insp.tenant_signed_name}` : 'Done; waiting for the tenant to sign',
    !insp ? { post: `/app/leases/${leaseId}/move-in/inspection`, label: 'Schedule it for the start date' }
      : !inspDone ? { href: `/app/inspections/${insp.id}/checklist`, label: 'Open the checklist' }
        : !insp.tenant_signed_at ? { href: `/app/portal/inspections/${insp.id}`, label: 'Review and sign the report', tenantHref: true } : null);

  // 6–9. Recorded by staff
  const keyTotal = r ? COUNTS.reduce((s, k) => s + (r[k] || 0), 0) : 0;
  add('keys', 'Keys and access handed over', 'staff', r && r.keys_handed_on,
    r && r.keys_handed_on ? `${keyTotal} item${keyTotal === 1 ? '' : 's'} on ${r.keys_handed_on}` : 'Not recorded');
  const readings = r ? ['electric_reading', 'gas_reading', 'water_reading'].filter((k) => r[k]).length : 0;
  add('meters', 'Meter readings taken', 'staff', r && r.meter_read_on && readings > 0,
    r && r.meter_read_on && readings ? `${readings} reading${readings === 1 ? '' : 's'} on ${r.meter_read_on}` : 'Not recorded');
  add('utilities', 'Utilities in the tenant’s name', 'staff', r && r.utilities_done, r && r.utilities_done ? (r.utilities_notes || 'Done') : 'Not confirmed');
  add('welcome', 'Welcome information shared (contacts, trash days, how to request repairs)', 'staff', r && r.welcome_done, r && r.welcome_done ? 'Done' : 'Not yet');

  const done = items.filter((i) => i.done).length;
  return { lease, ctx, row: r, items, done, total: items.length, ready: done === items.length, inspection: insp, movedIn: Boolean(r && r.moved_in_on) };
}

/** Saves what staff record by hand. Only fields in the form are changed. */
function save(leaseId, body, userId = null) {
  const lease = db.prepare('SELECT status FROM leases WHERE id = ?').get(leaseId);
  if (!lease) return null;
  if (['ended', 'cancelled'].includes(lease.status)) throw bad('This lease has ended.');
  const vals = {};
  for (const k of COUNTS) {
    if (body[k] === undefined) continue;
    const s = String(body[k]).trim();
    if (s === '') { vals[k] = null; continue; }
    if (!/^\d{1,3}$/.test(s)) throw bad('Counts: use whole numbers.');
    vals[k] = Number(s);
  }
  for (const k of TEXTS) if (body[k] !== undefined) vals[k] = String(body[k]).trim().slice(0, k === 'access_notes' || k === 'utilities_notes' ? 1000 : 60) || null;
  for (const k of DATES) {
    if (body[k] === undefined) continue;
    const s = String(body[k]).trim();
    if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('Dates: use a date.');
    vals[k] = s || null;
  }
  for (const k of ['utilities_done', 'welcome_done']) if (body[`has_${k}`] !== undefined) vals[k] = body[k] ? 1 : 0;
  db.prepare('INSERT OR IGNORE INTO lease_move_ins (lease_id, updated_by) VALUES (?, ?)').run(leaseId, userId);
  const keys = Object.keys(vals);
  if (keys.length) db.prepare(`UPDATE lease_move_ins SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = datetime('now') WHERE lease_id = ?`).run(...keys.map((k) => vals[k]), userId, leaseId);
  return row(leaseId);
}

/** Schedules the move-in inspection on the lease's start date (with the standard checklist). */
function scheduleInspection(ax, leaseId) {
  const lease = db.prepare('SELECT * FROM leases WHERE id = ?').get(leaseId);
  if (!lease) return null;
  const existing = moveInInspection(lease);
  if (existing) return existing;
  const ctx = accounting.leaseContext(leaseId);
  return require('./resources').create(ax, 'inspections', { property_id: ctx.property_id, unit_id: lease.unit_id, kind: 'move_in', scheduled_on: lease.start_date });
}

/**
 * Marks the tenant moved in on a date: the unit becomes occupied (once the
 * date has come) and the tenants get a welcome notification. Missing items
 * are allowed only when staff confirm (anyway), and are listed back.
 */
function complete(leaseId, { moved_in_on = today(), anyway = false } = {}, userId = null) {
  const c = check(leaseId);
  if (!c) return null;
  if (c.movedIn) throw bad('Already marked moved in.');
  if (!['active', 'notice'].includes(c.lease.status)) throw bad('The lease must be signed (active) first.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(moved_in_on))) throw bad('Moved in on: use a date.');
  const missing = c.items.filter((i) => !i.done);
  if (missing.length && !anyway) throw bad(`Not done yet: ${missing.map((i) => i.label.toLowerCase()).join('; ')}. Tick "Mark moved in anyway" to go ahead.`);
  db.prepare('INSERT OR IGNORE INTO lease_move_ins (lease_id) VALUES (?)').run(leaseId);
  db.prepare("UPDATE lease_move_ins SET moved_in_on = ?, completed_by = ?, updated_by = ?, updated_at = datetime('now') WHERE lease_id = ?").run(moved_in_on, userId, userId, leaseId);
  if (moved_in_on <= today()) db.prepare("UPDATE units SET status = 'occupied', updated_at = datetime('now') WHERE id = ?").run(c.lease.unit_id);
  for (const t of tenants(leaseId).filter((x) => x.user_id)) {
    notify.notify(t.user_id, { kind: 'moved_in', title: `Welcome to ${c.ctx.property_name}, unit ${c.ctx.unit_number}`, body: 'Your portal is where you pay rent, request repairs and message the office.', link: '/app/portal', dedupeKey: `movein:${leaseId}` });
  }
  return { ...check(leaseId), skipped: missing.map((i) => i.label) };
}

/** Undo a mistaken "moved in" (the unit status is left as it is). */
function reopen(leaseId, userId = null) {
  db.prepare("UPDATE lease_move_ins SET moved_in_on = NULL, completed_by = NULL, updated_by = ?, updated_at = datetime('now') WHERE lease_id = ?").run(userId, leaseId);
  return check(leaseId);
}

/**
 * For the portal: leases of a resident user that are not marked moved in and
 * start within 60 days (or started in the last 30), with the items the tenant
 * can act on.
 */
function forResident(userId) {
  const ids = db.prepare(`SELECT l.id FROM leases l JOIN lease_residents lr ON lr.lease_id = l.id JOIN residents r ON r.id = lr.resident_id
    WHERE r.user_id = ? AND lr.role IN ('primary', 'co_tenant') AND l.status IN ('draft', 'pending_signature', 'active')
    AND l.start_date BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM lease_move_ins m WHERE m.lease_id = l.id AND m.moved_in_on IS NOT NULL)
    ORDER BY l.start_date`).all(userId, addDays(today(), -30), addDays(today(), 60)).map((x) => x.id);
  return ids.map((id) => check(id)).filter(Boolean).map((c) => ({
    lease: c.lease, ctx: c.ctx, done: c.done, total: c.total,
    items: c.items.map((i) => ({ ...i, action: i.action && i.who === 'tenant' && !i.action.staffOnly && !i.action.post ? i.action : null })),
  }));
}

/** Leases starting in the next `days` days (or started in the last 14) that are not marked moved in, for staff lists. */
function upcoming(propertyIds, days = 30) {
  if (!propertyIds.length) return [];
  const ph = propertyIds.map(() => '?').join(',');
  return db.prepare(`SELECT l.id FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph})
    AND l.status IN ('draft', 'pending_signature', 'active') AND l.start_date BETWEEN ? AND ?
    AND NOT EXISTS (SELECT 1 FROM lease_move_ins m WHERE m.lease_id = l.id AND m.moved_in_on IS NOT NULL) ORDER BY l.start_date`)
    .all(...propertyIds, addDays(today(), -14), addDays(today(), days)).map((x) => check(x.id));
}

module.exports = { LEGAL_NOTE, check, save, scheduleInspection, complete, reopen, forResident, upcoming, moveInInspection };
