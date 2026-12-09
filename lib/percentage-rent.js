'use strict';
// Percentage rent: the tenant pays a share of sales above a breakpoint, on top of base rent.
//
// - Natural breakpoint: the year's base rent ÷ the rate (so overage starts once the
//   percentage of sales passes base rent). Base rent follows the lease's rent schedule.
// - Fixed breakpoint: an amount in the lease, with an optional second tier at a new rate.
// - Billing is cumulative for the calendar year: after each sales report, the overage on
//   year-to-date net sales (gross less exclusions) minus what was already billed is
//   charged; a downward correction is credited. The year's total is therefore exact.
// Breakpoints are not prorated for partial years yet; the lease decides (a person checks).
const { db } = require('../db');
const accounting = require('./accounting');

const err400 = (m) => Object.assign(new Error(m), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const cents = (v, field = 'amount') => {
  const n = Math.round(Number(String(v ?? '').replace(/[$,\s]/g, '')) * 100);
  if (String(v ?? '').trim() === '' || !Number.isSafeInteger(n) || n < 0) throw err400(`${field}: enter a dollar amount.`);
  return n;
};
const pct = (v, field) => {
  const n = Number(String(v ?? '').replace(/[%\s]/g, ''));
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw err400(`${field}: enter a percentage between 0 and 100.`);
  return Math.round(n * 1000) / 1000;
};

const getTerms = (leaseId) => db.prepare('SELECT * FROM lease_pct_rent_terms WHERE lease_id = ?').get(leaseId) || null;

function saveTerms(leaseId, body = {}, userId = null) {
  const type = body.breakpoint_type === 'fixed' ? 'fixed' : 'natural';
  const rate = pct(body.rate_pct, 'rate');
  const bp = type === 'fixed' ? cents(body.breakpoint, 'breakpoint') : null;
  const hasTier2 = String(body.rate2_pct ?? '').trim() !== '' || String(body.breakpoint2 ?? '').trim() !== '';
  const rate2 = hasTier2 ? pct(body.rate2_pct, 'second rate') : null;
  const bp2 = hasTier2 ? cents(body.breakpoint2, 'second breakpoint') : null;
  if (hasTier2 && type !== 'fixed') throw err400('second tier: use a fixed breakpoint to add a second tier.');
  if (hasTier2 && bp2 <= bp) throw err400('second breakpoint: must be higher than the first.');
  const due = Number(body.report_due_day || 20);
  if (!Number.isInteger(due) || due < 1 || due > 28) throw err400('report due day: enter a day from 1 to 28.');
  db.prepare(`INSERT INTO lease_pct_rent_terms (lease_id, rate_pct, breakpoint_type, breakpoint_cents, rate2_pct, breakpoint2_cents, report_due_day, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (lease_id) DO UPDATE SET rate_pct = excluded.rate_pct, breakpoint_type = excluded.breakpoint_type, breakpoint_cents = excluded.breakpoint_cents,
      rate2_pct = excluded.rate2_pct, breakpoint2_cents = excluded.breakpoint2_cents, report_due_day = excluded.report_due_day, updated_at = datetime('now')`)
    .run(leaseId, rate, type, bp, rate2, bp2, due, userId);
  return getTerms(leaseId);
}

/** Base rent for the months of the year the lease runs, from its rent schedule. */
function annualBaseRent(lease, year) {
  const sched = require('./commercial').schedule(lease);
  let total = 0;
  for (let m = 1; m <= 12; m++) {
    const first = `${year}-${String(m).padStart(2, '0')}-01`;
    const last = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
    if (lease.start_date > last || (lease.end_date && lease.end_date < first)) continue;
    const step = sched.filter((s) => s.effective_date <= first).pop() || sched[0];
    total += step ? step.rent_cents : lease.rent_cents;
  }
  return total;
}

/** Tiers as [{ from_cents, rate_pct }], lowest first. */
function tiers(lease, terms, year) {
  if (terms.breakpoint_type === 'natural') return [{ from_cents: Math.round(annualBaseRent(lease, year) * 100 / terms.rate_pct), rate_pct: terms.rate_pct }];
  const out = [{ from_cents: terms.breakpoint_cents, rate_pct: terms.rate_pct }];
  if (terms.rate2_pct && terms.breakpoint2_cents !== null) out.push({ from_cents: terms.breakpoint2_cents, rate_pct: terms.rate2_pct });
  return out;
}

function overage(salesCents, tierList) {
  let total = 0;
  tierList.forEach((t, i) => {
    const top = i + 1 < tierList.length ? tierList[i + 1].from_cents : Infinity;
    const band = Math.max(0, Math.min(salesCents, top) - t.from_cents);
    total += band * t.rate_pct / 100;
  });
  return Math.round(total);
}

const reportsFor = (leaseId) => db.prepare('SELECT * FROM lease_sales_reports WHERE lease_id = ? ORDER BY period DESC').all(leaseId);

/** Net of charges and credits already posted as this year's percentage rent. */
function billedFor(leaseId, year) {
  const charged = db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM charges WHERE lease_id = ? AND category = 'percentage_rent'
    AND status != 'void' AND period LIKE ?`).get(leaseId, `${year}-%`).s;
  const credited = db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM lease_credits WHERE lease_id = ? AND source_type = 'percentage_rent'
    AND source_id = ? AND status = 'active'`).get(leaseId, year).s;
  return charged - credited;
}

function yearSummary(lease, year, terms = getTerms(lease.id)) {
  if (!terms) return null;
  const rows = db.prepare('SELECT * FROM lease_sales_reports WHERE lease_id = ? AND period LIKE ? ORDER BY period').all(lease.id, `${year}-%`);
  const sales = rows.reduce((s, r) => s + r.gross_sales_cents - r.exclusions_cents, 0);
  const t = tiers(lease, terms, year);
  const due = overage(sales, t);
  const billed = billedFor(lease.id, year);
  return { year, months: rows.length, last_period: rows.length ? rows[rows.length - 1].period : null, sales_cents: sales, tiers: t, overage_cents: due, billed_cents: billed, to_bill_cents: due - billed };
}

/** Posts the difference between the year-to-date overage and what was billed. Returns the change in cents. */
function bill(lease, year, { on = today() } = {}, userId = null) {
  const s = yearSummary(lease, year);
  if (!s || s.to_bill_cents === 0) return 0;
  const through = s.last_period ? `through ${MONTHS[Number(s.last_period.slice(5)) - 1]} ${year}` : String(year);
  const description = `${year} percentage rent ${through}`;
  if (s.to_bill_cents > 0) {
    accounting.createCharge({ lease_id: lease.id, kind: 'other', amount_cents: s.to_bill_cents, due_date: on, period: s.last_period || `${year}-12`,
      description, account_key: 'percentage_rent', category: 'percentage_rent' }, userId);
  } else {
    accounting.createCredit({ lease_id: lease.id, amount_cents: -s.to_bill_cents, credit_date: on, description: `${description} (sales corrected)`,
      account_key: 'percentage_rent', source_type: 'percentage_rent', source_id: year }, userId);
  }
  return s.to_bill_cents;
}

/** Records (or corrects) a month's sales, then bills any change in overage for that year. */
function saveReport(lease, body = {}, userId = null, { on = today() } = {}) {
  if (!getTerms(lease.id)) throw err400('Set the percentage rent terms first.');
  const period = String(body.period || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw err400('month: choose the month the sales are for.');
  const gross = cents(body.gross_sales, 'gross sales');
  const excl = String(body.exclusions ?? '').trim() === '' ? 0 : cents(body.exclusions, 'exclusions');
  if (excl > gross) throw err400('exclusions: cannot be more than gross sales.');
  return accounting.tx(() => {
    db.prepare(`INSERT INTO lease_sales_reports (lease_id, period, gross_sales_cents, exclusions_cents, notes, reported_by) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (lease_id, period) DO UPDATE SET gross_sales_cents = excluded.gross_sales_cents, exclusions_cents = excluded.exclusions_cents,
        notes = excluded.notes, reported_by = excluded.reported_by, updated_at = datetime('now')`)
      .run(lease.id, period, gross, excl, String(body.notes || '').slice(0, 500), userId);
    return { billed: bill(lease, Number(period.slice(0, 4)), { on }, userId) };
  });
}

/** Daily: tells the property's staff once when last month's sales report is late. */
function remindLateReports({ on = today() } = {}) {
  const notify = require('./notify');
  const d = new Date(`${on}T00:00:00Z`);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const rows = db.prepare(`SELECT t.*, l.start_date, u.property_id, u.unit_number, p.name AS property_name FROM lease_pct_rent_terms t
    JOIN leases l ON l.id = t.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE l.status IN ('active', 'notice') AND t.report_due_day <= ? AND substr(l.start_date, 1, 7) <= ?
      AND NOT EXISTS (SELECT 1 FROM lease_sales_reports r WHERE r.lease_id = t.lease_id AND r.period = ?)`).all(d.getUTCDate(), prev, prev);
  let sent = 0;
  for (const r of rows) {
    const staff = db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(r.property_id).map((x) => x.user_id);
    const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((x) => x.id);
    for (const uid of new Set([...staff, ...admins])) {
      if (notify.notify(uid, { kind: 'sales_report_late', title: `Sales report for ${prev} is late: ${r.property_name} unit ${r.unit_number}`,
        body: `It was due on day ${r.report_due_day}.`, link: `/app/leases/${r.lease_id}/terms#percentage-rent`, dedupeKey: `sales:${r.lease_id}:${prev}` })) sent++;
    }
  }
  return rows.length;
}

module.exports = { MONTHS, getTerms, saveTerms, annualBaseRent, tiers, overage, reportsFor, billedFor, yearSummary, bill, saveReport, remindLateReports };
