'use strict';
// Year-end CAM / operating expense reconciliation.
//
// For a property and year: actual recoverable costs per pool (CAM, property tax,
// insurance) come from the ledger and can be adjusted by hand. Each commercial
// tenant's share = actual × pro-rata share % × days occupied in the year / days
// in the year. Their estimates billed that year (recurring CAM / tax / insurance
// charges) are subtracted: a shortfall is billed as a charge, an overpayment is
// credited. Posting is reversible (charges and credits are voided).
//
// Defaults (a person checks every reconciliation before posting; the lease decides):
// - Which pools a lease pays: NNN and percentage leases pay all three; modified
//   gross pays CAM only; gross and residential leases pay none.
// - CAM pool = repairs, utilities, landscaping, management fees and other expenses.
//   Capital improvements, turnover, marketing and legal are left out.
//   Caps, base years, gross-ups and admin fees are not applied yet.
const { db } = require('../db');
const accounting = require('./accounting');
const { CATEGORY_ACCOUNT } = require('./commercial');

const POOLS = ['cam', 'tax', 'insurance'];
const POOL_LABEL = { cam: 'CAM', tax: 'Property tax', insurance: 'Insurance' };
const POOL_ACCOUNTS = { cam: ['repairs', 'utilities', 'grounds', 'mgmt_fees', 'other_expense'], tax: ['taxes'], insurance: ['insurance'] };
const LEASE_POOLS = { nnn: POOLS, percentage: POOLS, modified_gross: ['cam'] };

const err400 = (m) => Object.assign(new Error(m), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const dayNo = (d) => Math.round(Date.parse(`${d}T00:00:00Z`) / 864e5);
const checkYear = (y) => {
  const n = Number(y);
  if (!Number.isInteger(n) || n < 2000 || n > 2100) throw err400('year: enter a year such as 2026.');
  return n;
};
const cents = (v) => {
  const n = Math.round(Number(String(v ?? '').replace(/[$,\s]/g, '')) * 100);
  if (!Number.isSafeInteger(n) || n < 0) throw err400('amount: enter a dollar amount.');
  return n;
};

/** Recoverable expenses booked in the ledger for the property and year, per pool. */
function ledgerActuals(propertyId, year) {
  const rows = db.prepare(`SELECT a.system_key, SUM(l.debit_cents - l.credit_cents) AS net
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE a.type = 'expense' AND l.property_id = ? AND e.entry_date BETWEEN ? AND ? GROUP BY a.system_key`).all(propertyId, `${year}-01-01`, `${year}-12-31`);
  const by = Object.fromEntries(rows.map((r) => [r.system_key, r.net]));
  return Object.fromEntries(POOLS.map((p) => [p, Math.max(0, POOL_ACCOUNTS[p].reduce((s, k) => s + (by[k] || 0), 0))]));
}

/** Commercial leases at the property that share costs and overlap the year. */
function leasesFor(propertyId, year) {
  return db.prepare(`SELECT l.*, u.unit_number,
      (SELECT GROUP_CONCAT(TRIM(r.first_name || ' ' || r.last_name), ', ') FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id) AS tenant
    FROM leases l JOIN units u ON u.id = l.unit_id
    WHERE u.property_id = ? AND l.lease_type IN (${Object.keys(LEASE_POOLS).map(() => '?').join(',')})
      AND COALESCE(l.pro_rata_share_pct, 0) > 0 AND l.status IN ('active', 'notice', 'ended')
      AND l.start_date <= ? AND (l.end_date IS NULL OR l.end_date >= ?)
    ORDER BY u.unit_number, l.id`).all(propertyId, ...Object.keys(LEASE_POOLS), `${year}-12-31`, `${year}-01-01`);
}

/** Estimates billed to the lease for the pool and year (not counting earlier true-ups). */
function billedFor(leaseId, category, year) {
  return db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM charges
    WHERE lease_id = ? AND category = ? AND status != 'void'
      AND (period LIKE ? OR (period IS NULL AND due_date LIKE ?))
      AND id NOT IN (SELECT charge_id FROM cam_rec_lines WHERE charge_id IS NOT NULL)`).get(leaseId, category, `${year}-%`, `${year}-%`).s;
}

/** The tenant lines for a year from the pool totals (nothing is saved). */
function compute(propertyId, year, actuals) {
  const y0 = dayNo(`${year}-01-01`);
  const y1 = dayNo(`${year}-12-31`);
  const yearDays = y1 - y0 + 1;
  const lines = [];
  for (const l of leasesFor(propertyId, year)) {
    const from = Math.max(y0, dayNo(l.start_date));
    const to = Math.min(y1, l.end_date ? dayNo(l.end_date) : y1);
    const occupied = Math.max(0, to - from + 1);
    for (const category of LEASE_POOLS[l.lease_type]) {
      const share = Math.round((actuals[category] || 0) * (l.pro_rata_share_pct / 100) * (occupied / yearDays));
      const billed = billedFor(l.id, category, year);
      lines.push({
        lease_id: l.id, unit_number: l.unit_number, tenant: l.tenant || '', lease_type: l.lease_type, category,
        share_pct: l.pro_rata_share_pct, occupied_days: occupied, year_days: yearDays,
        share_cents: share, billed_cents: billed, diff_cents: share - billed,
      });
    }
  }
  return lines;
}

const getRec = (propertyId, year) => db.prepare('SELECT * FROM cam_reconciliations WHERE property_id = ? AND year = ?').get(propertyId, year) || null;
const savedPools = (recId) => Object.fromEntries(db.prepare('SELECT category, actual_cents FROM cam_rec_pools WHERE rec_id = ?').all(recId).map((r) => [r.category, r.actual_cents]));
const savedLines = (recId) => db.prepare(`SELECT c.*, u.unit_number, l.lease_type,
    (SELECT GROUP_CONCAT(TRIM(r.first_name || ' ' || r.last_name), ', ') FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = c.lease_id) AS tenant
  FROM cam_rec_lines c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id WHERE c.rec_id = ? ORDER BY u.unit_number, c.lease_id, c.category`).all(recId);

/** Everything the page shows. Drafts are recomputed so they follow the ledger. */
function view(propertyId, year) {
  year = checkYear(year);
  const rec = getRec(propertyId, year);
  const ledger = ledgerActuals(propertyId, year);
  const actuals = rec ? { ...ledger, ...savedPools(rec.id) } : ledger;
  const lines = rec && rec.status === 'posted' ? savedLines(rec.id) : compute(propertyId, year, actuals);
  const sum = (k, f = () => true) => lines.filter(f).reduce((s, l) => s + l[k], 0);
  return {
    year, rec, ledger, actuals, lines,
    totals: {
      share: sum('share_cents'), billed: sum('billed_cents'),
      owed: sum('diff_cents', (l) => l.diff_cents > 0), refund: -sum('diff_cents', (l) => l.diff_cents < 0),
    },
  };
}

/** Saves the pool totals (blank = use the ledger figure) and the current tenant lines. */
function saveDraft(propertyId, year, body = {}, userId = null) {
  year = checkYear(year);
  const ledger = ledgerActuals(propertyId, year);
  return accounting.tx(() => {
    let rec = getRec(propertyId, year);
    if (rec && rec.status === 'posted') throw err400('This year is already posted. Undo the posting to change it.');
    if (!rec) rec = db.prepare('INSERT INTO cam_reconciliations (property_id, year, created_by) VALUES (?, ?, ?) RETURNING *').get(propertyId, year, userId);
    const up = db.prepare('INSERT INTO cam_rec_pools (rec_id, category, ledger_cents, actual_cents) VALUES (?, ?, ?, ?) ON CONFLICT (rec_id, category) DO UPDATE SET ledger_cents = excluded.ledger_cents, actual_cents = excluded.actual_cents');
    for (const p of POOLS) {
      const raw = body[`actual_${p}`];
      up.run(rec.id, p, ledger[p], raw === undefined || String(raw).trim() === '' ? ledger[p] : cents(raw));
    }
    storeLines(rec.id, compute(propertyId, year, savedPools(rec.id)));
    db.prepare("UPDATE cam_reconciliations SET updated_at = datetime('now') WHERE id = ?").run(rec.id);
    return getRec(propertyId, year);
  });
}

function storeLines(recId, lines) {
  db.prepare('DELETE FROM cam_rec_lines WHERE rec_id = ?').run(recId);
  const ins = db.prepare(`INSERT INTO cam_rec_lines (rec_id, lease_id, category, share_pct, occupied_days, year_days, share_cents, billed_cents, diff_cents)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const l of lines) ins.run(recId, l.lease_id, l.category, l.share_pct, l.occupied_days, l.year_days, l.share_cents, l.billed_cents, l.diff_cents);
}

/** Bills each shortfall and credits each overpayment. Every entry balances. */
function post(propertyId, year, { due_date } = {}, userId = null) {
  year = checkYear(year);
  const due = due_date && /^\d{4}-\d{2}-\d{2}$/.test(due_date) ? due_date : today();
  return accounting.tx(() => {
    let rec = getRec(propertyId, year);
    if (rec && rec.status === 'posted') throw err400('This year is already posted.');
    if (!rec) rec = saveDraft(propertyId, year, {}, userId);
    const lines = compute(propertyId, year, savedPools(rec.id));
    storeLines(rec.id, lines);
    const setCharge = db.prepare('UPDATE cam_rec_lines SET charge_id = ? WHERE rec_id = ? AND lease_id = ? AND category = ?');
    const setCredit = db.prepare('UPDATE cam_rec_lines SET credit_id = ? WHERE rec_id = ? AND lease_id = ? AND category = ?');
    for (const l of lines) {
      const description = `${year} ${POOL_LABEL[l.category]} reconciliation`;
      if (l.diff_cents > 0) {
        const id = accounting.createCharge({ lease_id: l.lease_id, kind: 'other', amount_cents: l.diff_cents, due_date: due, description, account_key: CATEGORY_ACCOUNT[l.category], category: l.category }, userId);
        setCharge.run(id, rec.id, l.lease_id, l.category);
      } else if (l.diff_cents < 0) {
        const id = accounting.createCredit({ lease_id: l.lease_id, amount_cents: -l.diff_cents, credit_date: due, description, account_key: CATEGORY_ACCOUNT[l.category], source_type: 'cam_reconciliation', source_id: rec.id }, userId);
        setCredit.run(id, rec.id, l.lease_id, l.category);
      }
    }
    db.prepare("UPDATE cam_reconciliations SET status = 'posted', due_date = ?, posted_at = datetime('now'), posted_by = ?, updated_at = datetime('now') WHERE id = ?").run(due, userId, rec.id);
    return getRec(propertyId, year);
  });
}

/** Voids the true-up charges and credits and reopens the year as a draft. */
function unpost(propertyId, year, userId = null) {
  year = checkYear(year);
  return accounting.tx(() => {
    const rec = getRec(propertyId, year);
    if (!rec || rec.status !== 'posted') throw err400('This year is not posted.');
    for (const l of db.prepare('SELECT * FROM cam_rec_lines WHERE rec_id = ?').all(rec.id)) {
      if (l.charge_id) accounting.voidCharge(l.charge_id, userId);
      if (l.credit_id) accounting.voidCredit(l.credit_id, userId);
    }
    db.prepare('UPDATE cam_rec_lines SET charge_id = NULL, credit_id = NULL WHERE rec_id = ?').run(rec.id);
    db.prepare("UPDATE cam_reconciliations SET status = 'draft', posted_at = NULL, posted_by = NULL, updated_at = datetime('now') WHERE id = ?").run(rec.id);
    return getRec(propertyId, year);
  });
}

/** Whether a property has any lease that shares costs (shows the link on the property page). */
const hasSharedCostLeases = (propertyId) => Boolean(db.prepare(`SELECT 1 FROM leases l JOIN units u ON u.id = l.unit_id
  WHERE u.property_id = ? AND l.lease_type IN ('nnn', 'percentage', 'modified_gross') LIMIT 1`).get(propertyId));

module.exports = { POOLS, POOL_LABEL, POOL_ACCOUNTS, LEASE_POOLS, ledgerActuals, leasesFor, billedFor, compute, view, saveDraft, post, unpost, hasSharedCostLeases };
