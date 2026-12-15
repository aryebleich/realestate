'use strict';
// One calendar for everything with a date: lease starts and ends, lease
// critical dates, tours, inspections, scheduled upkeep, repairs due,
// move-out cleanup, bills due, late-rent follow-ups, property tax
// installments, insurance renewals, loan maturities and rate resets, HOA
// cure dates, annual reports and to-dos.
//
// Each kind of event belongs to a staff role section (lib/roles.js), and
// events are limited to the properties the person can open. Read-only:
// clicking an event opens the record, where its own access applies.

const { db } = require('../db');
const R = require('./resources');

const TYPES = [
  // key, label, section, group
  ['lease_start', 'Lease starts', 'leasing', 'leasing'],
  ['lease_end', 'Lease ends', 'leasing', 'leasing'],
  ['critical', 'Lease deadlines', 'leasing', 'leasing'],
  ['tour', 'Tours', 'leasing', 'leasing'],
  ['inspection', 'Inspections', 'maintenance', 'repairs'],
  ['upkeep', 'Scheduled upkeep', 'maintenance', 'repairs'],
  ['repair', 'Repairs due', 'maintenance', 'repairs'],
  ['turn', 'Move-out cleanup', 'maintenance', 'repairs'],
  ['bill', 'Bills due', 'accounting', 'money'],
  ['collection', 'Late rent follow-ups', 'accounting', 'money'],
  ['tax', 'Property tax', 'financials', 'owner'],
  ['insurance', 'Insurance renewals', 'financials', 'owner'],
  ['loan', 'Loans', 'financials', 'owner'],
  ['entity', 'Annual reports', 'ownership', 'owner'],
  ['violation', 'HOA cure dates', 'associations', 'compliance'],
  ['task', 'To-dos', 'communication', 'tasks'],
  ['mine', 'My events', 'personal', 'mine'],
];
const GROUPS = [['leasing', 'Leasing'], ['repairs', 'Repairs & upkeep'], ['money', 'Money'], ['owner', "Owner's finances"], ['compliance', 'HOA'], ['tasks', 'To-dos'], ['mine', 'My events']];
const TYPE = Object.fromEntries(TYPES.map(([k, label, section, group]) => [k, { key: k, label, section, group }]));
const MAX_DAYS = 100;

const isOwner = (ax) => ax.roles.has('owner');
/** Who may see a section's events: admins, staff whose role covers it, owners (their own properties; not staff to-dos). */
function sees(ax, section) {
  if (section === 'personal') return canUse(ax); // a person's own events (my_events)
  if (ax.isAdmin) return true;
  if (ax.staff && ax.level(section) !== 'none') return true;
  return isOwner(ax) && section !== 'communication';
}
/** Whether the calendar is offered at all: admins, staff and owners. */
const canUse = (ax) => ax.isAdmin || Boolean(ax.staff) || isOwner(ax);

/** Property ids the person can open, with names. */
function propertiesFor(ax) {
  return R.list(ax, 'properties', {}, { max: 100000 }).data.map((p) => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
}

const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));

/**
 * Events between from and to (inclusive, YYYY-MM-DD), soonest first.
 * opts.types: keys to include (default all the person may see); opts.propertyId: one property.
 */
function events(ax, from, to, { types = null, propertyId = null } = {}) {
  if (!dateOk(from) || !dateOk(to) || to < from) throw Object.assign(new Error('Pick a valid date range.'), { status: 400 });
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > MAX_DAYS) throw Object.assign(new Error(`Up to ${MAX_DAYS} days at a time.`), { status: 400 });
  const props = propertiesFor(ax);
  let ids = props.map((p) => p.id);
  if (propertyId) ids = ids.filter((x) => x === propertyId);
  const allowed = TYPES.map(([k]) => k).filter((k) => sees(ax, TYPE[k].section) && (!types || types.includes(k)));
  const out = [];
  const want = (k) => allowed.includes(k);
  const IN = ids.length ? ids.join(',') : '0'; // ids are integers from the database
  const add = (type, date, title, sub, href, extra = {}) => out.push({ type, group: TYPE[type].group, date: String(date).slice(0, 10), title, sub, href, ...extra });
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const P = (r) => [r.property_name, r.unit_number ? `Unit ${r.unit_number}` : null].filter(Boolean).join(' · ');

  if (want('lease_start') || want('lease_end')) {
    for (const r of q(`SELECT l.id, l.start_date, l.end_date, l.status, u.unit_number, p.name AS property_name FROM leases l
        JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
        WHERE p.id IN (${IN}) AND l.status NOT IN ('cancelled') AND ((l.start_date BETWEEN ? AND ?) OR (l.end_date BETWEEN ? AND ?))`, from, to, from, to)) {
      if (want('lease_start') && r.start_date >= from && r.start_date <= to && r.status !== 'ended') add('lease_start', r.start_date, 'Lease starts', P(r), `/app/leases/${r.id}`, { tone: 'good' });
      if (want('lease_end') && r.end_date && r.end_date >= from && r.end_date <= to && ['active', 'notice'].includes(r.status)) add('lease_end', r.end_date, 'Lease ends', P(r), `/app/leases/${r.id}`, { tone: 'warn' });
    }
  }
  if (want('critical')) {
    for (const r of q(`SELECT c.id, c.lease_id, c.kind, c.due_date, c.description, u.unit_number, p.name AS property_name FROM lease_critical_dates c
        JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
        WHERE p.id IN (${IN}) AND c.status = 'open' AND c.due_date BETWEEN ? AND ?`, from, to)) {
      add('critical', r.due_date, String(r.kind).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), [P(r), r.description].filter(Boolean).join(' · '), `/app/leases/${r.lease_id}/terms`, { tone: 'bad' });
    }
  }
  if (want('tour')) {
    for (const r of q(`SELECT pr.id, pr.first_name, pr.last_name, pr.tour_at, p.name AS property_name FROM prospects pr JOIN properties p ON p.id = pr.property_id
        WHERE p.id IN (${IN}) AND pr.tour_at IS NOT NULL AND substr(pr.tour_at, 1, 10) BETWEEN ? AND ? AND pr.stage NOT IN ('lost', 'leased')`, from, to)) {
      add('tour', r.tour_at, `Tour: ${r.first_name} ${r.last_name || ''}`.trim(), r.property_name, `/app/prospects/${r.id}`, { time: String(r.tour_at).slice(11, 16) || null });
    }
  }
  if (want('inspection')) {
    for (const r of q(`SELECT i.id, i.kind, i.scheduled_on, u.unit_number, p.name AS property_name FROM inspections i JOIN properties p ON p.id = i.property_id
        LEFT JOIN units u ON u.id = i.unit_id WHERE p.id IN (${IN}) AND i.status IN ('scheduled', 'in_progress') AND i.scheduled_on BETWEEN ? AND ?`, from, to)) {
      add('inspection', r.scheduled_on, `${String(r.kind).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())} inspection`, P(r), `/app/inspections/${r.id}`);
    }
  }
  if (want('upkeep')) {
    for (const r of q(`SELECT s.id, s.title, s.next_due_on, u.unit_number, p.name AS property_name FROM pm_schedules s JOIN properties p ON p.id = s.property_id
        LEFT JOIN units u ON u.id = s.unit_id WHERE p.id IN (${IN}) AND s.active = 1 AND s.next_due_on BETWEEN ? AND ?`, from, to)) {
      add('upkeep', r.next_due_on, r.title, P(r), `/app/pm_schedules/${r.id}`);
    }
  }
  if (want('repair')) {
    for (const r of q(`SELECT w.id, w.title, w.due_by, w.scheduled_for, w.priority, u.unit_number, p.name AS property_name FROM work_orders w JOIN properties p ON p.id = w.property_id
        LEFT JOIN units u ON u.id = w.unit_id WHERE p.id IN (${IN}) AND w.status NOT IN ('completed', 'cancelled')
        AND ((w.due_by IS NOT NULL AND substr(w.due_by, 1, 10) BETWEEN ? AND ?) OR (w.scheduled_for IS NOT NULL AND substr(w.scheduled_for, 1, 10) BETWEEN ? AND ?))`, from, to, from, to)) {
      const urgent = r.priority === 'emergency' || r.priority === 'high' ? 'bad' : undefined;
      const inRange = (d) => d && d.slice(0, 10) >= from && d.slice(0, 10) <= to;
      if (inRange(r.scheduled_for)) add('repair', r.scheduled_for, `Repair visit: ${r.title}`, P(r), `/app/work_orders/${r.id}`, { time: String(r.scheduled_for).slice(11, 16) || null, tone: urgent });
      if (inRange(r.due_by)) add('repair', r.due_by, `Repair due: ${r.title}`, P(r), `/app/work_orders/${r.id}`, { tone: urgent });
    }
  }
  if (want('turn')) {
    for (const r of q(`SELECT t.id, t.title, t.due_on, u.unit_number, p.name AS property_name FROM turn_tasks t JOIN properties p ON p.id = t.property_id
        LEFT JOIN units u ON u.id = t.unit_id WHERE p.id IN (${IN}) AND t.status != 'done' AND t.due_on BETWEEN ? AND ?`, from, to)) {
      add('turn', r.due_on, r.title || 'Move-out cleanup', P(r), `/app/turn_tasks/${r.id}`);
    }
  }
  if (want('bill')) {
    for (const r of q(`SELECT b.id, b.due_date, b.amount_cents, b.description, v.company_name, p.name AS property_name FROM bills b JOIN properties p ON p.id = b.property_id
        LEFT JOIN vendors v ON v.id = b.vendor_id WHERE p.id IN (${IN}) AND b.status IN ('pending_approval', 'approved') AND b.due_date BETWEEN ? AND ?`, from, to)) {
      add('bill', r.due_date, `Bill: ${r.company_name || r.description || 'payment due'}`, r.property_name, `/app/bills/${r.id}`, { amount_cents: r.amount_cents });
    }
  }
  if (want('collection')) {
    for (const r of q(`SELECT c.id, c.next_action_on, c.promise_on, u.unit_number, p.name AS property_name FROM collection_cases c JOIN properties p ON p.id = c.property_id
        JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id
        WHERE p.id IN (${IN}) AND c.status = 'open' AND ((c.next_action_on BETWEEN ? AND ?) OR (c.promise_on BETWEEN ? AND ?))`, from, to, from, to)) {
      if (r.next_action_on && r.next_action_on >= from && r.next_action_on <= to) add('collection', r.next_action_on, 'Late rent follow-up', P(r), `/app/collections/${r.id}`);
      if (r.promise_on && r.promise_on >= from && r.promise_on <= to) add('collection', r.promise_on, 'Promised payment', P(r), `/app/collections/${r.id}`, { tone: 'warn' });
    }
  }
  if (want('tax')) {
    for (const r of q(`SELECT t.id, t.tax_year, t.first_due_on, t.first_paid_on, t.first_amount_cents, t.second_due_on, t.second_paid_on, t.second_amount_cents, t.appeal_deadline_on, p.name AS property_name
        FROM property_taxes t JOIN properties p ON p.id = t.property_id WHERE p.id IN (${IN})
        AND ((t.first_due_on BETWEEN ? AND ?) OR (t.second_due_on BETWEEN ? AND ?) OR (t.appeal_deadline_on BETWEEN ? AND ?))`, from, to, from, to, from, to)) {
      for (const [n, k] of [[1, 'first'], [2, 'second']]) {
        const d = r[`${k}_due_on`];
        if (d && d >= from && d <= to) add('tax', d, `Property tax ${r.tax_year} #${n}${r[`${k}_paid_on`] ? ' (paid)' : ''}`, r.property_name, `/app/property_taxes/${r.id}`, { tone: r[`${k}_paid_on`] ? 'muted' : 'bad', amount_cents: r[`${k}_amount_cents`], done: Boolean(r[`${k}_paid_on`]) });
      }
      if (r.appeal_deadline_on && r.appeal_deadline_on >= from && r.appeal_deadline_on <= to) add('tax', r.appeal_deadline_on, `Last day to appeal ${r.tax_year} assessment`, r.property_name, `/app/property_taxes/${r.id}`, { tone: 'warn' });
    }
  }
  if (want('insurance')) {
    for (const r of q(`SELECT x.id, x.carrier, x.kind, x.renews_on, p.name AS property_name FROM property_policies x JOIN properties p ON p.id = x.property_id
        WHERE p.id IN (${IN}) AND x.status = 'active' AND x.renews_on BETWEEN ? AND ?`, from, to)) {
      add('insurance', r.renews_on, `Insurance renews: ${r.carrier}`, r.property_name, `/app/property_policies/${r.id}`, { tone: 'bad' });
    }
  }
  if (want('loan')) {
    for (const r of q(`SELECT l.id, l.lender, l.maturity_on, l.rate_resets_on, p.name AS property_name FROM loans l JOIN properties p ON p.id = l.property_id
        WHERE p.id IN (${IN}) AND l.status = 'active' AND ((l.maturity_on BETWEEN ? AND ?) OR (l.rate_resets_on BETWEEN ? AND ?))`, from, to, from, to)) {
      if (r.maturity_on && r.maturity_on >= from && r.maturity_on <= to) add('loan', r.maturity_on, `Loan matures: ${r.lender}`, r.property_name, `/app/loans/${r.id}`, { tone: 'bad' });
      if (r.rate_resets_on && r.rate_resets_on >= from && r.rate_resets_on <= to) add('loan', r.rate_resets_on, `Rate resets: ${r.lender}`, r.property_name, `/app/loans/${r.id}`, { tone: 'warn' });
    }
  }
  if (want('entity')) {
    // Owners are not tied to one property: those the person can open (R.list), not the property filter.
    if (!propertyId) {
      const own = R.list(ax, 'owners', {}, { max: 100000 }).data.filter((o) => o.annual_report_due_on && o.annual_report_due_on >= from && o.annual_report_due_on <= to);
      for (const o of own) add('entity', o.annual_report_due_on, `Annual report: ${o.name}`, o.formation_state ? `Filed in ${o.formation_state}` : '', `/app/owners/${o.id}`, { tone: 'warn' });
    }
  }
  if (want('violation')) {
    for (const r of q(`SELECT v.id, v.cure_by, v.title, u.unit_number, p.name AS property_name FROM violations v JOIN properties p ON p.id = v.property_id
        LEFT JOIN units u ON u.id = v.unit_id WHERE p.id IN (${IN}) AND v.status IN ('open', 'notice_sent', 'hearing') AND v.cure_by BETWEEN ? AND ?`, from, to)) {
      add('violation', r.cure_by, `Cure by: ${r.title || 'violation'}`, P(r), `/app/violations/${r.id}`, { tone: 'warn' });
    }
  }
  if (want('task')) {
    // To-dos assigned to the person anywhere, open to-dos at their properties, and their own to-dos with no property.
    const scope = propertyId
      ? { sql: 't.property_id = ? AND (t.assigned_to = ? OR t.property_id IN (' + IN + '))', p: [propertyId, ax.userId] }
      : { sql: `(t.assigned_to = ? OR t.property_id IN (${IN}) OR (t.property_id IS NULL AND t.created_by = ?))`, p: [ax.userId, ax.userId] };
    for (const r of q(`SELECT t.id, t.title, t.due_on, t.assigned_to, p.name AS property_name FROM tasks t LEFT JOIN properties p ON p.id = t.property_id
        WHERE t.status = 'open' AND t.due_on BETWEEN ? AND ? AND ${scope.sql}`, from, to, ...scope.p)) {
      add('task', r.due_on, r.title, [r.property_name, r.assigned_to === ax.userId ? 'yours' : null].filter(Boolean).join(' · '), `/app/tasks/${r.id}`);
    }
  }
  if (want('mine')) {
    // The person's own events; one entry per day for events over several days (span gives the whole range).
    const where = propertyId ? 'AND e.property_id = ?' : '';
    for (const r of q(`SELECT e.id, e.title, e.starts_on, e.start_time, e.ends_on, p.name AS property_name FROM my_events e LEFT JOIN properties p ON p.id = e.property_id
        WHERE e.created_by = ? AND e.starts_on <= ? AND COALESCE(e.ends_on, e.starts_on) >= ? ${where}`, ax.userId, to, from, ...(propertyId ? [propertyId] : []))) {
      const last = r.ends_on && r.ends_on > r.starts_on ? r.ends_on : r.starts_on;
      let d = r.starts_on < from ? from : r.starts_on;
      const stop = last > to ? to : last;
      let first = true;
      for (let n = 0; d <= stop && n < 400; n += 1) {
        add('mine', d, r.title, r.property_name || '', `/app/my_events/${r.id}`, { time: first && d === r.starts_on ? r.start_time : null, span: last > r.starts_on ? { from: r.starts_on, to: last } : null, first });
        first = false;
        const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); d = x.toISOString().slice(0, 10);
      }
    }
  }
  const order = Object.fromEntries(TYPES.map(([k], i) => [k, i]));
  return out.sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || '') || order[a.type] - order[b.type]);
}

/** Types the person may see, for the filter. */
const typesFor = (ax) => TYPES.filter(([, , section]) => sees(ax, section)).map(([key, label, , group]) => ({ key, label, group }));
const groupsFor = (ax) => GROUPS.filter(([g]) => typesFor(ax).some((t) => t.group === g)).map(([key, label]) => ({ key, label }));

/** The weeks of a month grid (Sunday first): [[{ date, inMonth }]]. */
function monthGrid(month) {
  const [y, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const start = new Date(first); start.setUTCDate(1 - first.getUTCDay());
  const last = new Date(Date.UTC(y, m, 0));
  const end = new Date(last); end.setUTCDate(last.getUTCDate() + (6 - last.getUTCDay()));
  const weeks = []; let week = [];
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    week.push({ date: d.toISOString().slice(0, 10), inMonth: d.getUTCMonth() === m - 1, day: d.getUTCDate() });
    if (week.length === 7) { weeks.push(week); week = []; }
  }
  return { weeks, from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

module.exports = { TYPES, GROUPS, TYPE, MAX_DAYS, sees, canUse, propertiesFor, events, typesFor, groupsFor, monthGrid };
