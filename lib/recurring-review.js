'use strict';
// Recurring charges review: every current lease's rent and its other
// recurring charges (CAM, tax, insurance, parking, pets...) in one list, with
// the last period billed, the next due date and the day the nightly job will
// post it (5 days before), the monthly equivalent, and problems to look at:
//  - late to post: the posting day has passed and the charge is not billed
//  - lease not current: a charge is still on but the lease has ended
//  - past its end: a charge is still on after its own end date
//  - ends soon: the charge ends within 60 days
// It only reads; stopping or resuming a charge uses the same action as the
// lease terms page.

const { db } = require('../db');
const commercial = require('./commercial');

const POST_DAYS_BEFORE = 5; // the nightly jobs post this many days before the due date
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const monthOf = (d, k) => { const x = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1 + k, 1)); return x.toISOString().slice(0, 7); };
const bounds = (period) => { const [y, m] = period.split('-').map(Number); return { first: `${period}-01`, last: `${period}-${String(daysIn(y, m)).padStart(2, '0')}` }; };
const FACTOR = { monthly: 1, quarterly: 1 / 3, annually: 1 / 12 };
const PROBLEMS = { late: 'Late to post', lease_over: 'Lease not current', past_end: 'Past its end date', ends_soon: 'Ends within 60 days' };

const dueIn = (period, dueDay, start) => { const d = `${period}-${String(dueDay).padStart(2, '0')}`; return start > d ? start : d; };

/** The next period a charge should bill, from the month before `on` (so a late one shows), or null. */
function nextFor({ lease, startsOn, endsOn, bills, posted }, on) {
  for (let k = -1; k <= 36; k++) {
    const period = monthOf(on, k);
    const { first, last } = bounds(period);
    if (lease.start_date > last || startsOn > last) continue;
    if ((lease.end_date && lease.end_date < first) || (endsOn && endsOn < first)) return null;
    if (!bills(first, last) || posted(period)) continue;
    const due = dueIn(period, lease.rent_due_day, startsOn > lease.start_date ? startsOn : lease.start_date);
    return { period, due, post_on: addDays(due, -POST_DAYS_BEFORE) };
  }
  return null;
}

/** Every rent and recurring charge on current leases at these properties (and charges left on leases that ended). */
function review(propertyIds, { on = today() } = {}) {
  if (!propertyIds.length) return { rows: [], totals: [], counts: {} };
  const ph = propertyIds.map(() => '?').join(',');
  const leases = db.prepare(`SELECT l.*, u.unit_number, u.property_id, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE u.property_id IN (${ph}) AND (l.status IN ('active', 'notice')
      OR l.id IN (SELECT lease_id FROM lease_recurring_charges WHERE active = 1)) ORDER BY p.name, u.unit_number, l.start_date`).all(...propertyIds);
  const lastRent = db.prepare("SELECT period, due_date FROM charges WHERE lease_id = ? AND kind = 'rent' AND status != 'void' AND period IS NOT NULL ORDER BY period DESC LIMIT 1");
  const rentPosted = db.prepare("SELECT 1 FROM charges WHERE lease_id = ? AND kind = 'rent' AND period = ? AND status != 'void'");
  const lastRc = db.prepare("SELECT period, due_date FROM charges WHERE recurring_id = ? AND status != 'void' ORDER BY period DESC LIMIT 1");
  const rcPosted = db.prepare("SELECT 1 FROM charges WHERE recurring_id = ? AND period = ? AND status != 'void'");
  const rows = [];
  for (const l of leases) {
    const current = ['active', 'notice'].includes(l.status);
    const base = { lease_id: l.id, property_id: l.property_id, property_name: l.property_name, unit_number: l.unit_number, lease_status: l.status, lease_end: l.end_date };
    if (current) {
      const next = nextFor({ lease: l, startsOn: l.start_date, endsOn: l.end_date, bills: () => true, posted: (p) => Boolean(rentPosted.get(l.id, p)) }, on);
      const amount = next ? commercial.rentForPeriod(l, `${next.period}-01`) : l.rent_cents;
      const last = lastRent.get(l.id);
      rows.push({ ...base, key: `rent-${l.id}`, recurring_id: null, category: 'rent', label: 'Rent', description: '', frequency: 'monthly', amount_cents: amount, monthly_cents: l.rent_cents,
        active: true, start_date: l.start_date, end_date: l.end_date, last, next, problems: problems({ next, current, active: true, end: null, on }) });
    }
    for (const rc of commercial.recurringFor(l.id)) {
      if (!rc.active && !current) continue;
      const next = rc.active && current ? nextFor({ lease: l, startsOn: rc.start_date, endsOn: rc.end_date, bills: (first, last) => commercial.billsIn(rc, first, last), posted: (p) => Boolean(rcPosted.get(rc.id, p)) }, on) : null;
      rows.push({ ...base, key: `rc-${rc.id}`, recurring_id: rc.id, category: rc.category, label: commercial.CATEGORY_LABEL[rc.category], description: rc.description, frequency: rc.frequency,
        amount_cents: rc.amount_cents, monthly_cents: rc.active && (!rc.end_date || rc.end_date >= on) ? Math.round(rc.amount_cents * FACTOR[rc.frequency]) : 0,
        active: Boolean(rc.active), start_date: rc.start_date, end_date: rc.end_date, last: lastRc.get(rc.id), next, problems: rc.active ? problems({ next, current, active: true, end: rc.end_date, on }) : [] });
    }
  }
  // Monthly equivalent by category, for what is on.
  const byCat = new Map();
  for (const r of rows) if (r.active && r.monthly_cents && ['active', 'notice'].includes(r.lease_status)) {
    const t = byCat.get(r.category) || { category: r.category, label: r.label, count: 0, monthly_cents: 0 };
    t.count += 1; t.monthly_cents += r.monthly_cents; byCat.set(r.category, t);
  }
  const counts = {};
  for (const r of rows) for (const p of r.problems) counts[p] = (counts[p] || 0) + 1;
  return { rows, totals: [...byCat.values()].sort((a, b) => b.monthly_cents - a.monthly_cents), counts };
}

function problems({ next, current, end, on }) {
  const out = [];
  if (!current) out.push('lease_over');
  if (end && end < on) out.push('past_end');
  else if (end && end <= addDays(on, 60)) out.push('ends_soon');
  if (next && next.post_on < on) out.push('late');
  return out;
}

const CSV_HEAD = ['Property', 'Unit', 'Lease', 'Charge', 'Description', 'Frequency', 'Amount', 'Monthly equivalent', 'Status', 'Last billed', 'Next due', 'Posts on', 'Problems'];
function csvRows(rows) {
  const amt = (c) => ((c || 0) / 100).toFixed(2);
  return [CSV_HEAD, ...rows.map((r) => [r.property_name, r.unit_number, r.lease_id, r.label, r.description || '', r.frequency, amt(r.amount_cents), amt(r.monthly_cents),
    r.active ? 'on' : 'stopped', r.last ? r.last.period : '', r.next ? r.next.due : '', r.next ? r.next.post_on : '', r.problems.map((p) => PROBLEMS[p]).join('; ')])];
}

module.exports = { POST_DAYS_BEFORE, PROBLEMS, review, nextFor, csvRows };
