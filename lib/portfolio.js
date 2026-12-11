'use strict';
// Portfolio command center: everything a manager of a large, mixed portfolio
// (thousands of tenants, residential and commercial, many states) needs on one
// screen, inside the viewer's scope. Built from a few aggregate queries over
// unit-level facts, so it stays fast at portfolio scale.
//
// Segment: a unit is commercial when its property is commercial or its current
// lease is a commercial type (gross, modified gross, NNN, percentage); otherwise
// residential. Filters (segment, state, search) apply to the whole page.
const { db } = require('../db');
const reports = require('./reports');

const COMMERCIAL_LEASES = ['gross', 'modified_gross', 'nnn', 'percentage'];
const SEGMENTS = ['residential', 'commercial'];
const PER_PAGE = 25;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const inList = (arr) => arr.map(() => '?').join(',') || 'NULL';

// US states (and DC) on a tile grid: [code, name, column, row].
const STATES = [
  ['AK', 'Alaska', 0, 0], ['ME', 'Maine', 11, 0],
  ['VT', 'Vermont', 10, 1], ['NH', 'New Hampshire', 11, 1],
  ['WA', 'Washington', 1, 2], ['ID', 'Idaho', 2, 2], ['MT', 'Montana', 3, 2], ['ND', 'North Dakota', 4, 2], ['MN', 'Minnesota', 5, 2],
  ['IL', 'Illinois', 6, 2], ['WI', 'Wisconsin', 7, 2], ['MI', 'Michigan', 8, 2], ['NY', 'New York', 9, 2], ['RI', 'Rhode Island', 10, 2], ['MA', 'Massachusetts', 11, 2],
  ['OR', 'Oregon', 1, 3], ['NV', 'Nevada', 2, 3], ['WY', 'Wyoming', 3, 3], ['SD', 'South Dakota', 4, 3], ['IA', 'Iowa', 5, 3],
  ['IN', 'Indiana', 6, 3], ['OH', 'Ohio', 7, 3], ['PA', 'Pennsylvania', 8, 3], ['NJ', 'New Jersey', 9, 3], ['CT', 'Connecticut', 10, 3],
  ['CA', 'California', 1, 4], ['UT', 'Utah', 2, 4], ['CO', 'Colorado', 3, 4], ['NE', 'Nebraska', 4, 4], ['MO', 'Missouri', 5, 4],
  ['KY', 'Kentucky', 6, 4], ['WV', 'West Virginia', 7, 4], ['VA', 'Virginia', 8, 4], ['MD', 'Maryland', 9, 4], ['DE', 'Delaware', 10, 4],
  ['AZ', 'Arizona', 2, 5], ['NM', 'New Mexico', 3, 5], ['KS', 'Kansas', 4, 5], ['AR', 'Arkansas', 5, 5], ['TN', 'Tennessee', 6, 5],
  ['NC', 'North Carolina', 7, 5], ['SC', 'South Carolina', 8, 5], ['DC', 'District of Columbia', 9, 5],
  ['OK', 'Oklahoma', 4, 6], ['LA', 'Louisiana', 5, 6], ['MS', 'Mississippi', 6, 6], ['AL', 'Alabama', 7, 6], ['GA', 'Georgia', 8, 6],
  ['HI', 'Hawaii', 0, 7], ['TX', 'Texas', 4, 7], ['FL', 'Florida', 9, 7],
];
const BY_NAME = new Map(STATES.flatMap(([c, n]) => [[c.toLowerCase(), c], [n.toLowerCase(), c]]));
const stateCode = (v) => BY_NAME.get(String(v || '').trim().toLowerCase().replace(/\.$/, '')) || null;
const STATE_NAME = Object.fromEntries(STATES.map(([c, n]) => [c, n]));

/** One row per unit with its current lease (active or on notice). */
function unitFacts(propertyIds) {
  return db.prepare(`SELECT u.id AS unit_id, u.unit_number, u.status AS unit_status, u.area_sqft, u.market_rent_cents,
      p.id AS property_id, p.name AS property_name, p.city, p.state, p.property_type,
      l.id AS lease_id, l.status AS lease_status, l.rent_cents, l.end_date, l.lease_type, l.rentable_sqft
    FROM units u JOIN properties p ON p.id = u.property_id
    LEFT JOIN leases l ON l.id = (SELECT id FROM leases WHERE unit_id = u.id AND status IN ('active', 'notice') ORDER BY start_date DESC, id DESC LIMIT 1)
    WHERE u.property_id IN (${inList(propertyIds)})`).all(...propertyIds).map((r) => ({
    ...r,
    state_code: stateCode(r.state),
    segment: r.property_type === 'commercial' || COMMERCIAL_LEASES.includes(r.lease_type) ? 'commercial' : 'residential',
    occupied: r.unit_status === 'occupied' || r.unit_status === 'notice' || Boolean(r.lease_id),
  }));
}

/** AR balance and oldest unpaid due date per lease (credits and prepayments included). */
function balances(leaseIds) {
  if (!leaseIds.length) return new Map();
  const ar = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'ar'").get().id;
  const rows = db.prepare(`SELECT jl.lease_id, SUM(jl.debit_cents - jl.credit_cents) AS balance,
      (SELECT MIN(c.due_date) FROM charges c WHERE c.lease_id = jl.lease_id AND c.status = 'open') AS oldest_due
    FROM journal_lines jl WHERE jl.account_id = ? AND jl.lease_id IN (${inList(leaseIds)}) GROUP BY jl.lease_id`).all(ar, ...leaseIds);
  return new Map(rows.map((r) => [r.lease_id, r]));
}

function build(ax, { seg = '', state = '', q = '', sort = 'past_due', page = 1, on = today() } = {}) {
  const allIds = reports.propertyIdsFor(ax);
  const filters = {
    seg: SEGMENTS.includes(seg) ? seg : '',
    state: stateCode(state) || '',
    q: String(q || '').trim().slice(0, 80),
    sort: ['past_due', 'occupancy', 'rent', 'units', 'name', 'work'].includes(sort) ? sort : 'past_due',
    page: Math.max(1, Number.parseInt(page, 10) || 1),
  };
  const everything = unitFacts(allIds);
  const states = [...new Set(everything.map((u) => u.state_code).filter(Boolean))].sort();
  const segmentsPresent = SEGMENTS.filter((s) => everything.some((u) => u.segment === s));
  let units = everything;
  if (filters.seg) units = units.filter((u) => u.segment === filters.seg);
  if (filters.state) units = units.filter((u) => u.state_code === filters.state);
  const propIds = [...new Set(units.map((u) => u.property_id))];
  // Properties with no units yet still count when they match the filters.
  const emptyProps = db.prepare(`SELECT id, state, property_type FROM properties WHERE id IN (${inList(allIds)})
    AND NOT EXISTS (SELECT 1 FROM units WHERE property_id = properties.id)`).all(...allIds)
    .filter((p) => (!filters.state || stateCode(p.state) === filters.state) && (!filters.seg || (p.property_type === 'commercial' ? 'commercial' : 'residential') === filters.seg));
  for (const p of emptyProps) propIds.push(p.id);
  const ph = inList(propIds);

  const leaseIds = units.filter((u) => u.lease_id).map((u) => u.lease_id);
  const bal = balances(leaseIds);
  const pastDueOf = (u) => {
    const b = u.lease_id && bal.get(u.lease_id);
    return b && b.balance > 0 && b.oldest_due && b.oldest_due < on ? b.balance : 0;
  };
  const tenants = leaseIds.length ? db.prepare(`SELECT COUNT(DISTINCT resident_id) AS n FROM lease_residents WHERE lease_id IN (${inList(leaseIds)})`).get(...leaseIds).n : 0;

  // ---- headline numbers, overall and per segment
  const summarize = (list) => {
    const occ = list.filter((u) => u.occupied);
    const rent = occ.reduce((s, u) => s + (u.rent_cents || 0), 0);
    const sqft = occ.reduce((s, u) => s + (u.rentable_sqft || u.area_sqft || 0), 0);
    const pastDue = list.reduce((s, u) => s + pastDueOf(u), 0);
    return {
      units: list.length, occupied: occ.length, vacant: list.filter((u) => ['vacant', 'make_ready'].includes(u.unit_status) && !u.lease_id).length,
      notice: list.filter((u) => u.lease_status === 'notice' || u.unit_status === 'notice').length,
      occupancy_pct: pct(occ.length, list.length), rent_roll_cents: rent, avg_rent_cents: occ.length ? Math.round(rent / occ.length) : null,
      leased_sqft: sqft, rent_psf_year_cents: sqft ? Math.round((rent * 12) / sqft) : null,
      past_due_cents: pastDue, past_due_leases: list.filter((u) => pastDueOf(u) > 0).length,
      market_gap_cents: list.filter((u) => !u.occupied && u.market_rent_cents).reduce((s, u) => s + u.market_rent_cents, 0),
    };
  };
  const totals = summarize(units);
  const segments = SEGMENTS.map((s) => ({ key: s, ...summarize(units.filter((u) => u.segment === s)) })).filter((s) => s.units > 0);

  // ---- collections on charges due this month
  const month = on.slice(0, 7);
  const coll = leaseIds.length ? db.prepare(`SELECT COALESCE(SUM(c.amount_cents), 0) AS billed,
      COALESCE(SUM(CASE WHEN c.status = 'paid' THEN c.amount_cents ELSE COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0) END), 0) AS collected
    FROM charges c WHERE c.status != 'void' AND substr(c.due_date, 1, 7) = ? AND c.lease_id IN (${inList(leaseIds)})`).get(month, ...leaseIds) : { billed: 0, collected: 0 };
  const collections = { billed_cents: coll.billed, collected_cents: coll.collected, rate_pct: pct(coll.collected, coll.billed), outstanding_cents: coll.billed - coll.collected };

  // ---- aging (whole balance in the bucket of its oldest unpaid charge)
  const aging = { d30: 0, d60: 0, d90: 0, over90: 0 };
  for (const u of units) {
    const amt = pastDueOf(u);
    if (!amt) continue;
    const age = Math.floor((Date.parse(on) - Date.parse(bal.get(u.lease_id).oldest_due)) / 864e5);
    aging[age <= 30 ? 'd30' : age <= 60 ? 'd60' : age <= 90 ? 'd90' : 'over90'] += amt;
  }

  // ---- lease expirations, next 12 months, by segment
  const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(Number(on.slice(0, 4)), Number(on.slice(5, 7)) - 1 + i, 1)).toISOString().slice(0, 7));
  const expirations = months.map((m) => {
    const ending = units.filter((u) => u.lease_id && u.end_date && u.end_date.slice(0, 7) === m && u.end_date >= on);
    return { month: m, residential: ending.filter((u) => u.segment === 'residential').length, commercial: ending.filter((u) => u.segment === 'commercial').length,
      rent_cents: ending.reduce((s, u) => s + (u.rent_cents || 0), 0), commercial_sqft: ending.filter((u) => u.segment === 'commercial').reduce((s, u) => s + (u.rentable_sqft || u.area_sqft || 0), 0) };
  });
  const monthToMonth = units.filter((u) => u.lease_id && !u.end_date).length;

  // ---- by state (tile map and table)
  const byState = new Map();
  for (const u of units) {
    const k = u.state_code || '—';
    if (!byState.has(k)) byState.set(k, { code: k, name: STATE_NAME[k] || 'State not set', properties: new Set(), units: 0, occupied: 0, rent: 0, pastDue: 0, commercial: 0 });
    const s = byState.get(k);
    s.properties.add(u.property_id); s.units++; if (u.occupied) { s.occupied++; s.rent += u.rent_cents || 0; } s.pastDue += pastDueOf(u);
    if (u.segment === 'commercial') s.commercial++;
  }
  const stateRows = [...byState.values()].map((s) => ({ code: s.code, name: s.name, properties: s.properties.size, units: s.units, occupied: s.occupied,
    occupancy_pct: pct(s.occupied, s.units), rent_roll_cents: s.rent, past_due_cents: s.pastDue, commercial_units: s.commercial })).sort((a, b) => b.units - a.units);

  // ---- work, leasing and money that need someone
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const wo = one(`SELECT SUM(status NOT IN ('completed', 'cancelled')) AS open,
      SUM(priority = 'emergency' AND status NOT IN ('completed', 'cancelled')) AS emergency,
      SUM(status NOT IN ('completed', 'cancelled') AND created_at <= datetime(?, '-7 days')) AS aging,
      SUM(status NOT IN ('completed', 'cancelled') AND vendor_id IS NULL) AS unassigned,
      AVG(CASE WHEN completed_at IS NOT NULL AND created_at >= datetime(?, '-90 days') THEN julianday(completed_at) - julianday(created_at) END) AS avg_days
    FROM work_orders WHERE property_id IN (${ph})`, on, on, ...propIds);
  const apps = one(`SELECT COUNT(*) AS n FROM applications WHERE property_id IN (${ph}) AND status IN ('submitted', 'screening', 'review')`, ...propIds).n;
  const leads = one(`SELECT COUNT(*) AS n FROM prospects WHERE property_id IN (${ph}) AND stage NOT IN ('leased', 'lost')`, ...propIds).n;
  const approvals = one(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND (property_id IN (${ph}) OR property_id IS NULL)`, ...propIds).n;
  const bills = one(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s, SUM(due_date < ?) AS overdue FROM bills WHERE property_id IN (${ph}) AND status IN ('pending_approval', 'approved')`, on, ...propIds);
  const inspections = one(`SELECT COUNT(*) AS n FROM inspections WHERE property_id IN (${ph}) AND status = 'scheduled' AND scheduled_on < ?`, ...propIds, on).n;
  const critical = leaseIds.length ? one(`SELECT COUNT(*) AS n FROM lease_critical_dates WHERE status = 'open' AND due_date <= ? AND lease_id IN (${inList(leaseIds)})`, addDays(on, 30), ...leaseIds).n : 0;
  const ending30 = units.filter((u) => u.lease_id && u.end_date && u.end_date >= on && u.end_date <= addDays(on, 30)).length;
  const lastYear = Number(on.slice(0, 4)) - 1;
  const camDue = one(`SELECT COUNT(DISTINCT u.property_id) AS n FROM leases l JOIN units u ON u.id = l.unit_id
    WHERE u.property_id IN (${ph}) AND l.lease_type IN ('nnn', 'percentage', 'modified_gross') AND COALESCE(l.pro_rata_share_pct, 0) > 0
      AND l.start_date <= ? AND NOT EXISTS (SELECT 1 FROM cam_reconciliations r WHERE r.property_id = u.property_id AND r.year = ? AND r.status = 'posted')`, ...propIds, `${lastYear}-12-31`, lastYear).n;
  const prev = new Date(Date.UTC(Number(on.slice(0, 4)), Number(on.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  const lateSales = leaseIds.length ? one(`SELECT COUNT(*) AS n FROM lease_pct_rent_terms t JOIN leases l ON l.id = t.lease_id
    WHERE t.lease_id IN (${inList(leaseIds)}) AND t.report_due_day <= ? AND substr(l.start_date, 1, 7) <= ?
      AND NOT EXISTS (SELECT 1 FROM lease_sales_reports r WHERE r.lease_id = t.lease_id AND r.period = ?)`, ...leaseIds, Number(on.slice(8, 10)), prev, prev).n : 0;

  const coiLib = require('./coi');
  const coiTenants = coiLib.register(ax, { type: 'lease' }).problems;
  const coiVendors = coiLib.register(ax, { type: 'vendor' }).problems;
  const violLib = require('./violations');
  const violOverdue = violLib.overdueCount(violLib.staffPropertyIds(ax).filter((id) => propIds.includes(id)), on);
  const colLib = require('./collections');
  const colDue = colLib.attentionCount(colLib.staffPropertyIds(ax).filter((id) => propIds.includes(id)), on);
  const sees = (section) => ax.isAdmin || ax.roles.has('owner') || ax.level(section) !== 'none';
  const attention = [
    { key: 'emergency', section: 'maintenance', tone: 'high', count: wo.emergency || 0, label: 'Emergency work orders open', href: '/app/maintenance' },
    { key: 'past_due', section: 'accounting', tone: 'high', count: totals.past_due_leases, label: 'Tenants past due', amount: totals.past_due_cents, href: '/app/accounting' },
    { key: 'collections', section: 'accounting', tone: 'warn', count: colDue, label: 'Collection follow-ups due or plans behind', href: '/app/collections' },
    { key: 'over90', section: 'accounting', tone: 'high', count: aging.over90 ? 1 : 0, hideCount: true, label: 'Owed more than 90 days', amount: aging.over90, href: '/app/accounting' },
    { key: 'ending30', section: 'leasing', tone: 'warn', count: ending30, label: 'Leases ending in 30 days', href: '/app/leases?status=active' },
    { key: 'critical', section: 'leasing', tone: 'warn', count: critical, label: 'Critical lease dates in 30 days', href: '/app/leases' },
    { key: 'notice', section: 'leasing', tone: 'warn', count: totals.notice, label: 'Tenants on notice to move out', href: '/app/leases?status=notice' },
    { key: 'vacant', section: 'leasing', tone: 'warn', count: totals.vacant, label: 'Vacant units', amount: totals.market_gap_cents || null, amountLabel: 'market rent a month', href: '/app/units?status=vacant' },
    { key: 'applications', section: 'leasing', tone: 'warn', count: apps, label: 'Applications waiting for a decision', href: '/app/leasing' },
    { key: 'aging_wo', section: 'maintenance', tone: 'warn', count: wo.aging || 0, label: 'Work orders open more than 7 days', href: '/app/maintenance' },
    { key: 'unassigned', section: 'maintenance', tone: 'warn', count: wo.unassigned || 0, label: 'Work orders without a vendor', href: '/app/maintenance' },
    { key: 'inspections', section: 'maintenance', tone: 'warn', count: inspections, label: 'Inspections past their date', href: '/app/inspections' },
    { key: 'approvals', section: 'accounting', tone: 'warn', count: approvals, label: 'Approvals waiting', href: '/app/approvals' },
    { key: 'bills', section: 'accounting', tone: bills.overdue ? 'high' : 'info', count: bills.n, label: bills.overdue ? `Bills to pay (${bills.overdue} overdue)` : 'Bills to approve or pay', amount: bills.s, href: '/app/bills' },
    { key: 'cam', section: 'accounting', tone: 'info', count: camDue, label: `Properties without a ${lastYear} CAM reconciliation`, href: '/app/properties' },
    { key: 'sales', section: 'accounting', tone: 'info', count: lateSales, label: 'Late tenant sales reports', href: '/app/leases' },
    { key: 'coi_tenants', section: 'leasing', tone: 'high', count: coiTenants, label: 'Tenant insurance expired, missing or too low', href: '/app/insurance?type=lease&state=problem' },
    { key: 'coi_vendors', section: 'maintenance', tone: 'warn', count: coiVendors, label: 'Vendor insurance expired, missing or too low', href: '/app/insurance?type=vendor&state=problem' },
    { key: 'violations', section: 'associations', tone: 'warn', count: violOverdue, label: 'Violations past their cure date', href: '/app/violations?status=overdue' },
    { key: 'leads', section: 'leasing', tone: 'info', count: leads, label: 'Open leads in the pipeline', href: '/app/leasing' },
  ].filter((a) => a.count > 0 && sees(a.section));

  // ---- top past-due tenants
  const late = units.filter((u) => pastDueOf(u) > 0).sort((a, b) => pastDueOf(b) - pastDueOf(a)).slice(0, 10);
  const names = late.length ? new Map(db.prepare(`SELECT lr.lease_id, GROUP_CONCAT(TRIM(r.first_name || ' ' || r.last_name), ', ') AS n FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
    WHERE lr.lease_id IN (${inList(late.map((u) => u.lease_id))}) GROUP BY lr.lease_id`).all(...late.map((u) => u.lease_id)).map((r) => [r.lease_id, r.n])) : new Map();
  const delinquents = late.map((u) => ({
    lease_id: u.lease_id, tenant: names.get(u.lease_id) || `Lease #${u.lease_id} (no tenant on file)`, property_id: u.property_id, property_name: u.property_name, unit_number: u.unit_number,
    state: u.state_code, segment: u.segment, past_due_cents: pastDueOf(u), days_late: Math.floor((Date.parse(on) - Date.parse(bal.get(u.lease_id).oldest_due)) / 864e5),
  }));

  // ---- properties table
  const woBy = new Map(db.prepare(`SELECT property_id, COUNT(*) AS n FROM work_orders WHERE property_id IN (${ph}) AND status NOT IN ('completed', 'cancelled') GROUP BY property_id`).all(...propIds).map((r) => [r.property_id, r.n]));
  const unitsBy = new Map(propIds.map((pid) => [pid, []]));
  for (const u of units) unitsBy.get(u.property_id).push(u);
  const meta = new Map(db.prepare(`SELECT id, name, city, state, property_type FROM properties WHERE id IN (${ph})`).all(...propIds).map((p) => [p.id, p]));
  const rows = propIds.map((pid) => {
    const list = unitsBy.get(pid);
    const m = meta.get(pid);
    const s = summarize(list);
    const segs = [...new Set(list.map((u) => u.segment))];
    return { id: pid, name: m.name, city: m.city, state: stateCode(m.state) || m.state || '', property_type: m.property_type,
      segment: segs.length > 1 ? 'mixed' : segs[0] || (m.property_type === 'commercial' ? 'commercial' : 'residential'),
      units: s.units, occupancy_pct: s.occupancy_pct, rent_roll_cents: s.rent_roll_cents, past_due_cents: s.past_due_cents, open_work: woBy.get(pid) || 0,
      ending_90: list.filter((u) => u.end_date && u.end_date >= on && u.end_date <= addDays(on, 90)).length };
  });
  const needle = filters.q.toLowerCase();
  const matching = needle ? rows.filter((r) => `${r.name} ${r.city} ${r.state}`.toLowerCase().includes(needle)) : rows;
  const order = {
    past_due: (a, b) => b.past_due_cents - a.past_due_cents || a.name.localeCompare(b.name),
    occupancy: (a, b) => (a.occupancy_pct ?? 101) - (b.occupancy_pct ?? 101) || a.name.localeCompare(b.name),
    rent: (a, b) => b.rent_roll_cents - a.rent_roll_cents, units: (a, b) => b.units - a.units,
    work: (a, b) => b.open_work - a.open_work || a.name.localeCompare(b.name), name: (a, b) => a.name.localeCompare(b.name),
  }[filters.sort];
  matching.sort(order);
  const pages = Math.max(1, Math.ceil(matching.length / PER_PAGE));
  const pageNo = Math.min(filters.page, pages);

  // ---- income and expenses, last 12 months, for the filtered properties
  const first = new Date(Date.UTC(Number(on.slice(0, 4)), Number(on.slice(5, 7)) - 12, 1)).toISOString().slice(0, 7);
  const fin = new Map(db.prepare(`SELECT substr(e.entry_date, 1, 7) AS m,
      SUM(CASE WHEN a.type = 'income' THEN jl.credit_cents - jl.debit_cents ELSE 0 END) AS income,
      SUM(CASE WHEN a.type = 'expense' THEN jl.debit_cents - jl.credit_cents ELSE 0 END) AS expenses
    FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id
    WHERE jl.property_id IN (${ph}) AND e.entry_date >= ? AND e.entry_date <= ? GROUP BY m`).all(...propIds, `${first}-01`, `${month}-31`).map((r) => [r.m, r]));
  const finMonths = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)) + i, 1)).toISOString().slice(0, 7));
  const finance = finMonths.map((m) => ({ month: m, income: fin.get(m)?.income || 0, expenses: fin.get(m)?.expenses || 0 }));
  const noi12 = finance.reduce((s, m) => s + m.income - m.expenses, 0);
  const income12 = finance.reduce((s, m) => s + m.income, 0);

  return {
    on, filters, states, segmentsPresent, totals, tenants, segments, collections, aging, expirations, monthToMonth, stateRows,
    work: { open: wo.open || 0, emergency: wo.emergency || 0, avg_days: wo.avg_days ? Math.round(wo.avg_days * 10) / 10 : null },
    attention, delinquents, finance, noi12, margin_pct: income12 > 0 ? Math.round((noi12 / income12) * 100) : null,
    properties: { rows: matching.slice((pageNo - 1) * PER_PAGE, pageNo * PER_PAGE), total: matching.length, page: pageNo, pages, all: rows.length },
    propertyCount: propIds.length, stateCount: stateRows.filter((s) => s.code !== '—').length,
  };
}

module.exports = { build, STATES, stateCode, STATE_NAME, COMMERCIAL_LEASES, PER_PAGE };
