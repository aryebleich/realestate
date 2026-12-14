'use strict';
// The property overview: everything an owner or manager needs about one
// property on a single screen. Read-only; callers check access first.

const store = require('../db');
const { db } = store;

const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

/** Units with their current lease, main resident, rent, lease end and balance owed. */
function unitsWithLeases(propertyId) {
  return db.prepare(`
    SELECT u.id, u.unit_number, u.bedrooms, u.bathrooms, u.area_sqft, u.market_rent_cents, u.status,
           l.id AS lease_id, l.rent_cents, l.start_date, l.end_date, l.status AS lease_status, l.deposit_cents,
           (SELECT r.first_name || ' ' || r.last_name FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
             WHERE lr.lease_id = l.id ORDER BY lr.role = 'primary' DESC, lr.resident_id LIMIT 1) AS resident,
           (SELECT COUNT(*) FROM lease_residents lr WHERE lr.lease_id = l.id) AS people,
           COALESCE((SELECT SUM(c.amount_cents - COALESCE((SELECT SUM(pa.amount_cents) FROM payment_allocations pa WHERE pa.charge_id = c.id), 0))
             FROM charges c WHERE c.lease_id = l.id AND c.status = 'open' AND c.due_date < date('now')), 0) AS past_due_cents,
           (SELECT COUNT(*) FROM work_orders w WHERE w.unit_id = u.id AND w.status NOT IN ('completed', 'cancelled')) AS open_work
    FROM units u
    LEFT JOIN leases l ON l.id = (SELECT id FROM leases WHERE unit_id = u.id AND status IN ('active', 'notice') ORDER BY start_date DESC LIMIT 1)
    WHERE u.property_id = ?
    ORDER BY CAST(u.unit_number AS INTEGER), u.unit_number`).all(propertyId);
}

function money(propertyId) {
  const month = today().slice(0, 7);
  const year = today().slice(0, 4);
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const collected = one(`SELECT COALESCE(SUM(p.amount_cents), 0) AS s FROM payments p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id
    WHERE u.property_id = ? AND p.status = 'succeeded' AND substr(p.received_on, 1, 7) = ?`, propertyId, month).s;
  const billed = one(`SELECT COALESCE(SUM(c.amount_cents), 0) AS s FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id
    WHERE u.property_id = ? AND c.status != 'void' AND substr(c.due_date, 1, 7) = ?`, propertyId, month).s;
  const ytd = one(`SELECT
      COALESCE(SUM(CASE WHEN a.type = 'income' THEN jl.credit_cents - jl.debit_cents END), 0) AS income,
      COALESCE(SUM(CASE WHEN a.type = 'expense' THEN jl.debit_cents - jl.credit_cents END), 0) AS expenses
    FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id
    WHERE jl.property_id = ? AND substr(e.entry_date, 1, 4) = ?`, propertyId, year);
  const payables = one(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM bills WHERE property_id = ? AND status IN ('pending_approval', 'approved')`, propertyId);
  return { month, year, collected_cents: collected, billed_cents: billed, income_ytd_cents: ytd.income, expenses_ytd_cents: ytd.expenses,
    noi_ytd_cents: ytd.income - ytd.expenses, payables_count: payables.n, payables_cents: payables.s };
}

/** Owner's monthly picture from the property's own numbers (only what is filled in). */
function ownerMath(p, scheduledRentCents) {
  const monthly = (annual) => (annual ? Math.round(annual / 12) : 0);
  const costs = {
    mortgage: p.mortgage_payment_cents || 0,
    tax: monthly(p.property_tax_annual_cents),
    insurance: monthly(p.insurance_premium_annual_cents),
    hoa: p.hoa_fee_monthly_cents || 0,
  };
  const fixed = costs.mortgage + costs.tax + costs.insurance + costs.hoa;
  const value = p.estimated_value_cents || p.purchase_price_cents || null;
  const equity = value !== null && p.mortgage_balance_cents !== null && p.mortgage_balance_cents !== undefined ? value - p.mortgage_balance_cents : null;
  const noiAnnual = (scheduledRentCents - costs.tax - costs.insurance - costs.hoa) * 12;
  return {
    costs, fixed_monthly_cents: fixed,
    cash_flow_monthly_cents: fixed ? scheduledRentCents - fixed : null,
    equity_cents: equity,
    cap_rate_pct: value ? Math.round((noiAnnual / value) * 1000) / 10 : null,
  };
}

/** Upcoming dates for this property, soonest first. */
function keyDates(p, horizonDays = 90, { financials = false } = {}) {
  const end = plusDays(horizonDays);
  const out = [];
  const add = (date, kind, label, href, tone = 'warn') => { if (date && date >= today() && date <= end) out.push({ date, kind, label, href, tone }); };
  db.prepare(`SELECT l.id, l.end_date, u.unit_number FROM leases l JOIN units u ON u.id = l.unit_id
    WHERE u.property_id = ? AND l.status IN ('active', 'notice') AND l.end_date BETWEEN ? AND ?`).all(p.id, today(), end)
    .forEach((l) => add(l.end_date, 'Lease ends', `Unit ${l.unit_number}`, `/app/leases/${l.id}`));
  // People who see owner's financials get each tax installment and policy; others the summary dates as before.
  const PC = require('./property-costs');
  const has = financials ? PC.hasRecords(p.id) : { tax: false, insurance: false };
  if (!has.insurance) add(p.insurance_renews_on, 'Insurance renews', p.insurance_carrier || 'Property insurance', `/app/properties/${p.id}?tab=details`, 'bad');
  if (!has.tax) add(p.property_tax_due_on, 'Property tax due', 'Tax payment', `/app/properties/${p.id}?tab=details`, 'bad');
  if (financials) out.push(...PC.upcoming(p.id, horizonDays));
  if (financials) {
    for (const l of require('./loans').upcoming(p.id, horizonDays)) {
      if (l.maturity_on && l.maturity_on <= end) out.push({ date: l.maturity_on < today() ? today() : l.maturity_on, kind: 'Loan matures', label: `${l.lender}${l.maturity_on < today() ? ' · matured' : ''}`, href: `/app/loans/${l.id}`, tone: 'bad' });
      add(l.rate_resets_on, 'Rate resets', l.lender, `/app/loans/${l.id}`);
    }
  }
  db.prepare(`SELECT i.id, i.scheduled_on, i.kind, u.unit_number FROM inspections i LEFT JOIN units u ON u.id = i.unit_id
    WHERE i.property_id = ? AND i.status = 'scheduled' AND i.scheduled_on BETWEEN ? AND ?`).all(p.id, today(), end)
    .forEach((i) => add(i.scheduled_on, 'Inspection', `${String(i.kind).replace(/_/g, ' ')}${i.unit_number ? ` · Unit ${i.unit_number}` : ''}`, `/app/inspections/${i.id}`, 'neutral'));
  db.prepare(`SELECT id, next_due_on, title FROM pm_schedules WHERE property_id = ? AND active = 1 AND next_due_on BETWEEN ? AND ?`).all(p.id, today(), end)
    .forEach((s) => add(s.next_due_on, 'Maintenance', s.title, `/app/pm_schedules/${s.id}`, 'neutral'));
  for (const cd of require('./commercial').upcomingCritical([p.id], horizonDays)) {
    out.push({ date: cd.due_date < today() ? today() : cd.due_date, kind: require('./commercial').humanKind(cd.kind), label: `Unit ${cd.unit_number}${cd.description ? ` · ${cd.description}` : ''}${cd.due_date < today() ? ' · overdue' : ''}`, href: `/app/leases/${cd.lease_id}/terms`, tone: 'bad' });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 12);
}

function forProperty(p, { financials = false } = {}) {
  const units = unitsWithLeases(p.id);
  const occupied = units.filter((u) => ['occupied', 'notice'].includes(u.status)).length;
  const scheduled = units.reduce((s, u) => s + (u.rent_cents || 0), 0);
  const marketTotal = units.reduce((s, u) => s + (u.market_rent_cents || 0), 0);
  const pastDue = units.reduce((s, u) => s + (u.past_due_cents || 0), 0);
  return {
    units,
    counts: { units: units.length, occupied, vacant: units.filter((u) => u.status === 'vacant').length, notice: units.filter((u) => u.status === 'notice').length,
      occupancy_pct: units.length ? Math.round((occupied / units.length) * 1000) / 10 : null },
    rent: { scheduled_cents: scheduled, market_cents: marketTotal, gap_cents: marketTotal - scheduled, past_due_cents: pastDue },
    money: money(p.id),
    owner: ownerMath(p, scheduled),
    dates: keyDates(p, 90, { financials }),
    loans: financials ? require('./loans').forProperty(p.id) : null,
    costs: financials ? require('./property-costs').forProperty(p.id) : null,
    work: db.prepare(`SELECT w.id, w.title, w.status, w.priority, w.created_at, u.unit_number FROM work_orders w LEFT JOIN units u ON u.id = w.unit_id
      WHERE w.property_id = ? AND w.status NOT IN ('completed', 'cancelled')
      ORDER BY CASE w.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, w.id DESC LIMIT 6`).all(p.id),
    bills: db.prepare(`SELECT b.id, b.bill_date, b.amount_cents, b.status, b.description, v.company_name FROM bills b LEFT JOIN vendors v ON v.id = b.vendor_id
      WHERE b.property_id = ? ORDER BY b.bill_date DESC, b.id DESC LIMIT 5`).all(p.id),
    documents: db.prepare("SELECT id, title, original_name, mime_type, size_bytes, created_at FROM attachments WHERE entity_type = 'property' AND entity_id = ? ORDER BY id DESC LIMIT 20").all(p.id),
  };
}


// ------------------------------------------------------------------ tabs
const TABS = [
  ['overview', 'Overview', null], ['units', 'Units', null], ['leases', 'Leases', 'leasing'], ['money', 'Money', 'accounting'],
  ['repairs', 'Repairs', 'maintenance'], ['documents', 'Documents', 'documents'],
];

/** Every lease at the property: current, upcoming and past. */
function leasesTab(propertyId, { accounting = false } = {}) {
  const rows = db.prepare(`SELECT l.id, l.status, l.start_date, l.end_date, l.rent_cents, l.deposit_cents, u.id AS unit_id, u.unit_number,
      (SELECT GROUP_CONCAT(r.first_name || ' ' || r.last_name, ', ') FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id) AS residents
    FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id = ?
    ORDER BY CASE WHEN l.status IN ('active', 'notice') THEN 0 WHEN l.status IN ('draft', 'pending_signature') THEN 1 ELSE 2 END, l.end_date IS NULL, l.end_date, l.id DESC`).all(propertyId);
  if (accounting) {
    const accountingLib = require('./accounting');
    for (const l of rows) if (['active', 'notice', 'ended'].includes(l.status)) l.balance_cents = accountingLib.leaseBalance(l.id);
  }
  return {
    current: rows.filter((l) => ['active', 'notice'].includes(l.status)),
    upcoming: rows.filter((l) => ['draft', 'pending_signature'].includes(l.status)),
    past: rows.filter((l) => ['ended', 'cancelled'].includes(l.status)).slice(0, 50),
    pastTotal: rows.filter((l) => ['ended', 'cancelled'].includes(l.status)).length,
  };
}

/** Income and expenses by month for the last 12 months, plus bills. */
function moneyTab(propertyId) {
  const start = new Date(); start.setUTCDate(1); start.setUTCMonth(start.getUTCMonth() - 11);
  const from = start.toISOString().slice(0, 7);
  const byMonth = db.prepare(`SELECT substr(e.entry_date, 1, 7) AS month,
      COALESCE(SUM(CASE WHEN a.type = 'income' THEN jl.credit_cents - jl.debit_cents END), 0) AS income,
      COALESCE(SUM(CASE WHEN a.type = 'expense' THEN jl.debit_cents - jl.credit_cents END), 0) AS expenses
    FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id
    WHERE jl.property_id = ? AND substr(e.entry_date, 1, 7) >= ? GROUP BY month ORDER BY month`).all(propertyId, from);
  const months = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(start); d.setUTCMonth(start.getUTCMonth() + i);
    const m = d.toISOString().slice(0, 7);
    const r = byMonth.find((x) => x.month === m) || { income: 0, expenses: 0 };
    months.push({ month: m, income: r.income, expenses: r.expenses, net: r.income - r.expenses });
  }
  const bills = db.prepare(`SELECT b.id, b.bill_date, b.due_date, b.amount_cents, b.status, b.description, v.company_name FROM bills b LEFT JOIN vendors v ON v.id = b.vendor_id
    WHERE b.property_id = ? ORDER BY b.bill_date DESC, b.id DESC LIMIT 25`).all(propertyId);
  return { months, bills, totals: months.reduce((t, m) => ({ income: t.income + m.income, expenses: t.expenses + m.expenses }), { income: 0, expenses: 0 }) };
}

/** Repairs, equipment and upkeep at the property. */
function repairsTab(propertyId) {
  const wo = `SELECT w.id, w.title, w.status, w.priority, w.created_at, w.completed_at, u.id AS unit_id, u.unit_number FROM work_orders w LEFT JOIN units u ON u.id = w.unit_id WHERE w.property_id = ?`;
  return {
    open: db.prepare(`${wo} AND w.status NOT IN ('completed', 'cancelled') ORDER BY CASE w.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, w.id DESC`).all(propertyId),
    done: db.prepare(`${wo} AND w.status IN ('completed', 'cancelled') ORDER BY COALESCE(w.completed_at, w.created_at) DESC LIMIT 15`).all(propertyId),
    assets: db.prepare('SELECT a.id, a.kind, a.name, a.installed_on, a.last_service_on, u.unit_number FROM assets a LEFT JOIN units u ON u.id = a.unit_id WHERE a.property_id = ? ORDER BY u.unit_number IS NOT NULL, u.unit_number, a.kind, a.name').all(propertyId),
    upkeep: db.prepare('SELECT s.id, s.title, s.next_due_on, u.unit_number FROM pm_schedules s LEFT JOIN units u ON u.id = s.unit_id WHERE s.property_id = ? AND s.active = 1 ORDER BY s.next_due_on LIMIT 30').all(propertyId),
  };
}

/** One summary line per property, for the properties list cards. */
function cards(propertyIds) {
  if (!propertyIds.length) return new Map();
  const ph = propertyIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT p.id,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id) AS units,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND u.status IN ('occupied', 'notice')) AS occupied,
      (SELECT COALESCE(SUM(l.rent_cents), 0) FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id = p.id AND l.status IN ('active', 'notice')) AS rent_cents,
      (SELECT COUNT(*) FROM work_orders w WHERE w.property_id = p.id AND w.status NOT IN ('completed', 'cancelled')) AS open_work
    FROM properties p WHERE p.id IN (${ph})`).all(...propertyIds);
  return new Map(rows.map((r) => [r.id, r]));
}

/** The rent roll as CSV rows: one line per unit, as lenders and accountants expect. */
function rentRoll(p) {
  const units = unitsWithLeases(p.id);
  const columns = [
    { key: 'unit_number', label: 'Unit' }, { key: 'status', label: 'Status' }, { key: 'bedrooms', label: 'Beds' }, { key: 'bathrooms', label: 'Baths' },
    { key: 'area_sqft', label: 'Sq ft' }, { key: 'resident', label: 'Resident' }, { key: 'start_date', label: 'Lease start' }, { key: 'end_date', label: 'Lease end' },
    { key: 'rent_cents', label: 'Rent', type: 'money' }, { key: 'market_rent_cents', label: 'Market rent', type: 'money' },
    { key: 'deposit_cents', label: 'Deposit', type: 'money' }, { key: 'past_due_cents', label: 'Past due', type: 'money' },
  ];
  const rows = units.map((u) => ({ ...u, status: String(u.status).replace(/_/g, ' '), past_due_cents: u.lease_id ? u.past_due_cents : null }));
  const sum = (k) => units.reduce((s, u) => s + (u[k] || 0), 0);
  rows.push({ unit_number: 'Total', status: `${units.filter((u) => u.lease_id).length} of ${units.length} leased`,
    rent_cents: sum('rent_cents'), market_rent_cents: sum('market_rent_cents'), deposit_cents: sum('deposit_cents'), past_due_cents: sum('past_due_cents') });
  return { columns, rows };
}

module.exports = {
  TABS, leasesTab, moneyTab, repairsTab, rentRoll, forProperty, cards, ownerMath, keyDates };
