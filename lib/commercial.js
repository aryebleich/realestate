'use strict';
// Commercial lease terms: recurring charges (NNN, CAM, tax, insurance,
// parking...), the rent schedule (escalations, stepped and free rent) and
// critical dates. Posting is idempotent: running it twice posts nothing new.

const { db } = require('../db');

const LEASE_TYPES = ['residential_fixed', 'month_to_month', 'gross', 'modified_gross', 'nnn', 'percentage'];
const CATEGORIES = ['cam', 'tax', 'insurance', 'parking', 'storage', 'pet', 'utility', 'trash', 'amenity', 'other'];
const FREQUENCIES = ['monthly', 'quarterly', 'annually'];
const CRITICAL_KINDS = ['renewal_option', 'notice_deadline', 'termination_option', 'expansion_option', 'right_of_first_refusal', 'rent_review', 'coi_due', 'cam_reconciliation', 'other'];

// Ledger account and charge kind for each recurring category.
const CATEGORY_ACCOUNT = { cam: 'cam_recovery', tax: 'tax_recovery', insurance: 'insurance_recovery', parking: 'parking', storage: 'parking', pet: 'other_income', utility: 'utility', trash: 'utility', amenity: 'other_income', other: 'other_income' };
const CATEGORY_KIND = { utility: 'utility', trash: 'utility' };
const CATEGORY_LABEL = { cam: 'CAM', tax: 'Property tax', insurance: 'Insurance', parking: 'Parking', storage: 'Storage', pet: 'Pet rent', utility: 'Utilities', trash: 'Trash', amenity: 'Amenity fee', other: 'Other' };

const err400 = (m) => Object.assign(new Error(m), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const monthIndex = (d) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const cents = (v) => {
  const n = Math.round(Number(String(v ?? '').replace(/[$,\s]/g, '')) * 100);
  if (!Number.isSafeInteger(n) || n < 0) throw err400('amount: enter a dollar amount.');
  return n;
};

// ---------------------------------------------------------------------------
// Rent schedule
// ---------------------------------------------------------------------------
const stepsFor = (leaseId) => db.prepare('SELECT * FROM lease_rent_steps WHERE lease_id = ? ORDER BY effective_date').all(leaseId);

function nextRent(before, step) {
  if (step.method === 'fixed') return Math.round(step.value);
  if (step.method === 'amount') return before + Math.round(step.value);
  return Math.round(before * (1 + step.value / 100));
}

/**
 * Monthly rent for the period starting on `first` (YYYY-MM-01). Steps that
 * take effect later than that month were not in force yet, so the rent is
 * what it was before the earliest of them.
 */
function rentForPeriod(lease, first) {
  const later = db.prepare('SELECT rent_before_cents FROM lease_rent_steps WHERE lease_id = ? AND applied_at IS NOT NULL AND effective_date > ? ORDER BY effective_date LIMIT 1').get(lease.id, first);
  return later ? later.rent_before_cents : lease.rent_cents;
}

/** Projected schedule: each step with the rent it leads to (applied steps show what happened). */
function schedule(lease) {
  const steps = stepsFor(lease.id);
  const firstApplied = steps.find((s) => s.applied_at);
  let rent = firstApplied ? firstApplied.rent_before_cents : lease.rent_cents;
  const out = [{ effective_date: lease.start_date, rent_cents: rent, label: 'Lease start', applied: true }];
  for (const s of steps) {
    rent = s.applied_at ? s.rent_after_cents : nextRent(rent, s);
    out.push({ id: s.id, effective_date: s.effective_date, rent_cents: rent, label: describeStep(s), applied: Boolean(s.applied_at), note: s.note });
  }
  return out;
}

function describeStep(s) {
  if (s.method === 'fixed') return s.value === 0 ? 'Free rent' : 'Rent set to a fixed amount';
  if (s.method === 'amount') return `Increase of $${(s.value / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  return `Increase of ${s.value}%`;
}

function addStep(leaseId, input, userId = null) {
  const effective = String(input.effective_date || '');
  if (!isDate(effective) || !effective.endsWith('-01')) throw err400('effective date: rent changes take effect on the first of a month.');
  const method = String(input.method || '');
  if (!['fixed', 'percent', 'amount'].includes(method)) throw err400('change: choose new rent, % increase or $ increase.');
  const value = method === 'percent' ? Number(input.value) : cents(input.value);
  if (!(value >= 0) || (method === 'percent' && value > 100)) throw err400('value: enter a positive number (percent at most 100).');
  try {
    return db.prepare('INSERT INTO lease_rent_steps (lease_id, effective_date, method, value, note, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .get(leaseId, effective, method, value, String(input.note || '').slice(0, 200), userId).id;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw err400('effective date: this lease already has a rent change on that date.');
    throw e;
  }
}

/** Adds a % (or $) increase on every lease anniversary month from the first one until the lease end. */
function addAnnualEscalations(lease, { method = 'percent', value, every_months = 12 } = {}, userId = null) {
  const months = Math.max(1, Math.min(60, Number(every_months) || 12));
  if (!lease.end_date) throw err400('Annual escalations need a lease end date.');
  const start = monthIndex(lease.start_date);
  const added = [];
  for (let i = start + months; ; i += months) {
    const date = `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`;
    if (date > lease.end_date) break;
    if (db.prepare('SELECT 1 FROM lease_rent_steps WHERE lease_id = ? AND effective_date = ?').get(lease.id, date)) continue;
    added.push(addStep(lease.id, { effective_date: date, method, value, note: 'Scheduled escalation' }, userId));
  }
  return added;
}

/** Applies rent steps due by `on` + daysBefore (in date order): updates the lease rent and records before/after. */
function applyRentSteps({ on = today(), daysBefore = 5 } = {}) {
  const until = addDays(on, daysBefore);
  const due = db.prepare(`SELECT s.* FROM lease_rent_steps s JOIN leases l ON l.id = s.lease_id
    WHERE s.applied_at IS NULL AND s.effective_date <= ? AND l.status IN ('active', 'notice', 'pending_signature', 'draft') ORDER BY s.lease_id, s.effective_date`).all(until);
  let applied = 0;
  for (const s of due) {
    const lease = db.prepare('SELECT id, rent_cents FROM leases WHERE id = ?').get(s.lease_id);
    const after = nextRent(lease.rent_cents, s);
    db.exec('SAVEPOINT rent_step');
    try {
      db.prepare("UPDATE leases SET rent_cents = ?, updated_at = datetime('now') WHERE id = ?").run(after, lease.id);
      db.prepare("UPDATE lease_rent_steps SET applied_at = datetime('now'), rent_before_cents = ?, rent_after_cents = ? WHERE id = ?").run(lease.rent_cents, after, s.id);
      db.exec('RELEASE rent_step');
      applied++;
    } catch (e) { db.exec('ROLLBACK TO rent_step'); db.exec('RELEASE rent_step'); throw e; }
  }
  return applied;
}

// ---------------------------------------------------------------------------
// Recurring charges
// ---------------------------------------------------------------------------
const recurringFor = (leaseId) => db.prepare('SELECT * FROM lease_recurring_charges WHERE lease_id = ? ORDER BY active DESC, category, id').all(leaseId);

function addRecurring(leaseId, input, userId = null) {
  const category = String(input.category || '');
  if (!CATEGORIES.includes(category)) throw err400('type: choose what the charge is for.');
  const frequency = FREQUENCIES.includes(input.frequency) ? input.frequency : 'monthly';
  const amount = cents(input.amount);
  if (amount <= 0) throw err400('amount: must be more than zero.');
  if (!isDate(input.start_date)) throw err400('start date: enter a date.');
  if (input.end_date && (!isDate(input.end_date) || input.end_date < input.start_date)) throw err400('end date: must be on or after the start date.');
  return db.prepare(`INSERT INTO lease_recurring_charges (lease_id, category, description, amount_cents, frequency, start_date, end_date, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(leaseId, category, String(input.description || '').slice(0, 200), amount, frequency, input.start_date, input.end_date || null, userId).id;
}

function setRecurringActive(id, active) {
  db.prepare("UPDATE lease_recurring_charges SET active = ?, updated_at = datetime('now') WHERE id = ?").run(active ? 1 : 0, id);
}

/** Whether a recurring charge bills in the month starting on `first`. */
function billsIn(rc, first, last) {
  if (!rc.active || rc.start_date > last || (rc.end_date && rc.end_date < first)) return false;
  const gap = monthIndex(first) - monthIndex(rc.start_date);
  if (gap < 0) return false;
  return rc.frequency === 'monthly' || (rc.frequency === 'quarterly' && gap % 3 === 0) || (rc.frequency === 'annually' && gap % 12 === 0);
}

/** Posts every recurring charge that is due for the month of `on` (within daysBefore of its due date). */
function postRecurringCharges({ on = today(), daysBefore = 5 } = {}) {
  const accounting = require('./accounting');
  const results = [];
  for (const target of [on, addDays(on, daysBefore)]) {
    const [y, m] = target.split('-').map(Number);
    const period = target.slice(0, 7);
    const first = `${period}-01`;
    const last = `${period}-${String(daysIn(y, m)).padStart(2, '0')}`;
    const rows = db.prepare(`SELECT rc.*, l.rent_due_day, l.start_date AS lease_start, l.end_date AS lease_end FROM lease_recurring_charges rc JOIN leases l ON l.id = rc.lease_id
      WHERE rc.active = 1 AND l.status IN ('active', 'notice') AND l.start_date <= ? AND (l.end_date IS NULL OR l.end_date >= ?)`).all(last, first);
    for (const rc of rows) {
      if (!billsIn(rc, first, last)) continue;
      if (db.prepare("SELECT 1 FROM charges WHERE recurring_id = ? AND period = ? AND status != 'void'").get(rc.id, period)) continue;
      const dueDay = `${period}-${String(rc.rent_due_day).padStart(2, '0')}`;
      const due = rc.start_date > dueDay ? rc.start_date : dueDay;
      if (on < addDays(due, -daysBefore)) continue;
      const label = `${CATEGORY_LABEL[rc.category]}${rc.description ? ` · ${rc.description}` : ''} ${period}`;
      try {
        results.push(accounting.createCharge({ lease_id: rc.lease_id, kind: CATEGORY_KIND[rc.category] || 'fee', amount_cents: rc.amount_cents, due_date: due, period,
          description: label, account_key: CATEGORY_ACCOUNT[rc.category], category: rc.category, recurring_id: rc.id }));
      } catch (e) {
        if (!/UNIQUE/.test(e.message)) throw e;
      }
    }
  }
  return results.length;
}

/** Monthly equivalent of a lease's active recurring charges (for rent rolls and NNN totals). */
function monthlyRecurring(leaseId) {
  const factor = { monthly: 1, quarterly: 1 / 3, annually: 1 / 12 };
  return Math.round(recurringFor(leaseId).filter((r) => r.active && (!r.end_date || r.end_date >= today()))
    .reduce((s, r) => s + r.amount_cents * factor[r.frequency], 0));
}

// ---------------------------------------------------------------------------
// Critical dates
// ---------------------------------------------------------------------------
const criticalFor = (leaseId) => db.prepare("SELECT * FROM lease_critical_dates WHERE lease_id = ? ORDER BY status = 'open' DESC, due_date").all(leaseId);

function addCriticalDate(leaseId, input, userId = null) {
  const kind = String(input.kind || '');
  if (!CRITICAL_KINDS.includes(kind)) throw err400('type: choose a kind of date.');
  if (!isDate(input.due_date)) throw err400('date: enter a date.');
  const remind = Math.max(0, Math.min(365, parseInt(input.remind_days, 10) || 60));
  return db.prepare('INSERT INTO lease_critical_dates (lease_id, kind, due_date, remind_days, description, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .get(leaseId, kind, input.due_date, remind, String(input.description || '').slice(0, 300), userId).id;
}

function setCriticalStatus(id, status) {
  if (!['open', 'done', 'waived'].includes(status)) throw err400('status: unknown.');
  db.prepare('UPDATE lease_critical_dates SET status = ? WHERE id = ?').run(status, id);
}

/** Open critical dates for these properties up to `days` ahead (overdue ones included). */
function upcomingCritical(propertyIds, days = 90) {
  if (!propertyIds.length) return [];
  const ph = propertyIds.map(() => '?').join(',');
  return db.prepare(`SELECT cd.*, l.id AS lease_id, u.unit_number, u.property_id, p.name AS property_name FROM lease_critical_dates cd
    JOIN leases l ON l.id = cd.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE cd.status = 'open' AND u.property_id IN (${ph}) AND cd.due_date <= ? ORDER BY cd.due_date`).all(...propertyIds, addDays(today(), days));
}

/** Notifies the property's staff once, when a critical date enters its reminder window. */
function remindCritical({ on = today() } = {}) {
  const notify = require('./notify');
  const rows = db.prepare(`SELECT cd.*, u.property_id, u.unit_number, p.name AS property_name FROM lease_critical_dates cd
    JOIN leases l ON l.id = cd.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE cd.status = 'open' AND cd.notified_at IS NULL AND date(cd.due_date, '-' || cd.remind_days || ' days') <= ?`).all(on);
  for (const cd of rows) {
    const staff = db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(cd.property_id).map((r) => r.user_id);
    const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
    for (const uid of new Set([...staff, ...admins])) {
      notify.notify(uid, { kind: 'critical_date', title: `${humanKind(cd.kind)} on ${cd.due_date}: ${cd.property_name} unit ${cd.unit_number}`,
        body: cd.description, link: `/app/leases/${cd.lease_id}/terms`, dedupeKey: `critical:${cd.id}` });
    }
    db.prepare("UPDATE lease_critical_dates SET notified_at = datetime('now') WHERE id = ?").run(cd.id);
  }
  return rows.length;
}
const humanKind = (k) => (k === 'coi_due' ? 'COI due' : k === 'cam_reconciliation' ? 'CAM reconciliation' : k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' '));

/** Daily job: rent changes first (so rent posts at the new amount), then recurring charges and reminders. */
function daily({ on = today() } = {}) {
  return { rent_steps: applyRentSteps({ on }), recurring: postRecurringCharges({ on }), reminders: remindCritical({ on }), late_sales_reports: require('./percentage-rent').remindLateReports({ on }), insurance: require('./coi').remind({ on }), violations: require('./violations').remind({ on }), collections: require('./collections').daily({ on }) };
}

module.exports = {
  LEASE_TYPES, CATEGORIES, FREQUENCIES, CRITICAL_KINDS, CATEGORY_LABEL, CATEGORY_ACCOUNT, humanKind,
  rentForPeriod, schedule, stepsFor, addStep, addAnnualEscalations, applyRentSteps, describeStep,
  recurringFor, addRecurring, setRecurringActive, postRecurringCharges, monthlyRecurring, billsIn,
  criticalFor, addCriticalDate, setCriticalStatus, upcomingCritical, remindCritical, daily,
};
