'use strict';
// Accounting: a double-entry general ledger with receivables (charges and
// payments), payables (vendor bills), banking (import, matching,
// reconciliation), budgets, owner statements and 1099 totals.
//
// Rules:
//  - Every money event posts a balanced journal entry. Entries are never
//    changed or deleted (database triggers enforce this); a correction is a
//    reversing entry.
//  - A lease's balance is its accounts-receivable balance: charges increase
//    it, payments reduce it. Payment allocations record which charges a
//    payment paid (oldest first) and are re-derived whenever anything changes.
//  - Amounts are integer cents.

const crypto = require('node:crypto');
const { db } = require('../db');

// ---------------------------------------------------------------------------
// Transactions that nest (savepoints)
// ---------------------------------------------------------------------------
let spCounter = 0;
function tx(fn) {
  const name = `sp_${++spCounter}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const out = fn();
    db.exec(`RELEASE ${name}`);
    return out;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const err400 = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
const accountCache = new Map();
function acct(key) {
  if (!accountCache.has(key)) {
    const row = db.prepare('SELECT id FROM gl_accounts WHERE system_key = ?').get(key);
    if (!row) throw new Error(`missing ledger account: ${key}`);
    accountCache.set(key, row.id);
  }
  return accountCache.get(key);
}
const accounts = () => db.prepare('SELECT * FROM gl_accounts WHERE active = 1 ORDER BY code').all();
const CHARGE_ACCOUNT = { rent: 'rent', late_fee: 'late_fee', deposit: 'deposits', utility: 'utility', fee: 'other_income', other: 'other_income' };

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------
/** Posts a balanced entry. lines: [{ account (id or system key), debit, credit, property_id, lease_id, vendor_id, memo }] */
function post({ date = today(), memo = '', source_type, source_id = null, property_id = null, lines, userId = null, reverses_id = null }) {
  const clean = lines
    .map((l) => ({ ...l, account_id: typeof l.account === 'number' ? l.account : acct(l.account), debit: Math.round(l.debit || 0), credit: Math.round(l.credit || 0) }))
    .filter((l) => l.debit > 0 || l.credit > 0);
  const dr = clean.reduce((s, l) => s + l.debit, 0);
  const cr = clean.reduce((s, l) => s + l.credit, 0);
  if (!clean.length || dr !== cr) throw new Error(`unbalanced journal entry (${dr} != ${cr})`);
  return tx(() => {
    const { id } = db.prepare('INSERT INTO journal_entries (entry_date, memo, source_type, source_id, property_id, reverses_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .get(date, memo, source_type, source_id, property_id, reverses_id, userId);
    const ins = db.prepare('INSERT INTO journal_lines (entry_id, account_id, property_id, lease_id, vendor_id, debit_cents, credit_cents, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const l of clean) ins.run(id, l.account_id, l.property_id ?? property_id, l.lease_id ?? null, l.vendor_id ?? null, l.debit, l.credit, l.memo || '');
    return id;
  });
}

/** Entries for a source that have not been reversed. */
function liveEntries(sourceType, sourceId) {
  return db.prepare(`SELECT * FROM journal_entries e WHERE source_type = ? AND source_id = ? AND reverses_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = e.id)`).all(sourceType, sourceId);
}

function reverse(entryId, { date = today(), memo, userId = null } = {}) {
  const e = db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(entryId);
  const lines = db.prepare('SELECT * FROM journal_lines WHERE entry_id = ?').all(entryId);
  return post({
    date, memo: memo || `Reversal of entry #${entryId}: ${e.memo}`, source_type: e.source_type, source_id: e.source_id,
    property_id: e.property_id, reverses_id: e.id, userId,
    lines: lines.map((l) => ({ account: l.account_id, debit: l.credit_cents, credit: l.debit_cents, property_id: l.property_id, lease_id: l.lease_id, vendor_id: l.vendor_id })),
  });
}
const reverseAll = (type, id, opts) => liveEntries(type, id).forEach((e) => reverse(e.id, opts));

function entryLines(entryId) {
  return db.prepare('SELECT l.*, a.code, a.name AS account_name FROM journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.id').all(entryId);
}

// ---------------------------------------------------------------------------
// Receivables
// ---------------------------------------------------------------------------
function leaseContext(leaseId) {
  const row = db.prepare(`SELECT l.*, u.property_id, u.unit_number, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id
    JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(leaseId);
  if (!row) throw err400('lease: not found.');
  return row;
}

function createCharge({ lease_id, kind, amount_cents, due_date, description = '', period = null, parent_charge_id = null, account_key = null, category = null, recurring_id = null }, userId = null) {
  if (!CHARGE_ACCOUNT[kind]) throw err400('kind: unknown charge type.');
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw err400('amount: must be more than zero.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(due_date))) throw err400('due date: must be a date (YYYY-MM-DD).');
  const lease = leaseContext(lease_id);
  return tx(() => {
    const account = acct(account_key || CHARGE_ACCOUNT[kind]);
    const { id } = db.prepare(`INSERT INTO charges (lease_id, kind, account_id, description, amount_cents, due_date, period, parent_charge_id, created_by, category, recurring_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(lease_id, kind, account, description, amount_cents, due_date, period, parent_charge_id, userId, category, recurring_id);
    post({
      date: due_date, memo: `${chargeLabel(kind)} · ${lease.property_name} unit ${lease.unit_number}${description ? ` · ${description}` : ''}`,
      source_type: 'charge', source_id: id, property_id: lease.property_id, userId,
      lines: [
        { account: 'ar', debit: amount_cents, lease_id },
        { account, credit: amount_cents, lease_id },
      ],
    });
    allocateLease(lease_id);
    return id;
  });
}

function voidCharge(chargeId, userId = null) {
  const c = db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId);
  if (!c) return null;
  if (c.status === 'void') return c;
  tx(() => {
    db.prepare("UPDATE charges SET status = 'void', voided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(chargeId);
    reverseAll('charge', chargeId, { userId });
    allocateLease(c.lease_id);
  });
  return db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId);
}

/** A credit lowers what the tenant owes (debit the income account, credit AR). Not cash. */
function createCredit({ lease_id, amount_cents, credit_date = today(), description = '', account_key = 'other_income', source_type = null, source_id = null }, userId = null) {
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw err400('amount: must be more than zero.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(credit_date))) throw err400('date: must be a date (YYYY-MM-DD).');
  const lease = leaseContext(lease_id);
  return tx(() => {
    const account = acct(account_key);
    const { id } = db.prepare(`INSERT INTO lease_credits (lease_id, account_id, amount_cents, credit_date, description, source_type, source_id, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(lease_id, account, amount_cents, credit_date, description, source_type, source_id, userId);
    post({
      date: credit_date, memo: `Credit · ${lease.property_name} unit ${lease.unit_number}${description ? ` · ${description}` : ''}`,
      source_type: 'lease_credit', source_id: id, property_id: lease.property_id, userId,
      lines: [
        { account, debit: amount_cents, lease_id },
        { account: 'ar', credit: amount_cents, lease_id },
      ],
    });
    allocateLease(lease_id);
    return id;
  });
}

function voidCredit(creditId, userId = null) {
  const c = db.prepare('SELECT * FROM lease_credits WHERE id = ?').get(creditId);
  if (!c || c.status === 'void') return c || null;
  tx(() => {
    db.prepare("UPDATE lease_credits SET status = 'void', voided_at = datetime('now') WHERE id = ?").run(creditId);
    reverseAll('lease_credit', creditId, { userId });
    allocateLease(c.lease_id);
  });
  return db.prepare('SELECT * FROM lease_credits WHERE id = ?').get(creditId);
}

const chargeLabel = (kind) => ({ rent: 'Rent', late_fee: 'Late fee', deposit: 'Security deposit', utility: 'Utilities', fee: 'Fee', other: 'Charge' }[kind] || kind);

/** Brings a payment's ledger posting in line with its current status and amount. */
function syncPayment(paymentId, userId = null) {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!p) return;
  const lease = leaseContext(p.lease_id);
  const live = liveEntries('payment', p.id);
  const posted = live.reduce((s, e) => s + db.prepare("SELECT COALESCE(SUM(debit_cents), 0) AS d FROM journal_lines WHERE entry_id = ? AND account_id = ?").get(e.id, acct('cash')).d, 0);
  const wanted = p.status === 'succeeded' ? p.amount_cents : 0;
  if (posted === wanted) return;
  tx(() => {
    for (const e of live) reverse(e.id, { userId, memo: `Payment #${p.id} ${p.status}` });
    if (wanted > 0) {
      post({
        date: p.received_on, memo: `Payment #${p.id} (${p.method}${p.reference ? ` ${p.reference}` : ''}) · ${lease.property_name} unit ${lease.unit_number}`,
        source_type: 'payment', source_id: p.id, property_id: lease.property_id, userId,
        lines: [{ account: 'cash', debit: wanted, lease_id: p.lease_id }, { account: 'ar', credit: wanted, lease_id: p.lease_id }],
      });
    }
    allocateLease(p.lease_id);
  });
}

/**
 * Re-derives which charges each payment paid: succeeded payments in date
 * order pay open charges oldest-due first. Deterministic, so any change
 * (new charge, voided payment) leaves a consistent picture.
 */
function allocateLease(leaseId) {
  tx(() => {
    db.prepare('DELETE FROM payment_allocations WHERE charge_id IN (SELECT id FROM charges WHERE lease_id = ?)').run(leaseId);
    const charges = db.prepare("SELECT id, amount_cents FROM charges WHERE lease_id = ? AND status != 'void' ORDER BY due_date, id").all(leaseId)
      .map((c) => ({ ...c, left: c.amount_cents }));
    // Payments and lease credits pay charges oldest first; only payments are recorded as allocations.
    const payments = db.prepare(`SELECT id, amount_cents, received_on AS d, 0 AS credit FROM payments WHERE lease_id = ? AND status = 'succeeded'
      UNION ALL SELECT id, amount_cents, credit_date AS d, 1 AS credit FROM lease_credits WHERE lease_id = ? AND status = 'active'
      ORDER BY d, credit, id`).all(leaseId, leaseId);
    const ins = db.prepare('INSERT INTO payment_allocations (payment_id, charge_id, amount_cents) VALUES (?, ?, ?)');
    let ci = 0;
    for (const p of payments) {
      let left = p.amount_cents;
      while (left > 0 && ci < charges.length) {
        const c = charges[ci];
        const amt = Math.min(left, c.left);
        if (!p.credit) ins.run(p.id, c.id, amt);
        c.left -= amt;
        left -= amt;
        if (c.left === 0) ci++;
      }
    }
    const setStatus = db.prepare("UPDATE charges SET status = ?, updated_at = datetime('now') WHERE id = ? AND status != ?");
    for (const c of charges) {
      const s = c.left === 0 ? 'paid' : 'open';
      setStatus.run(s, c.id, s);
    }
  });
}

/** Positive: the resident owes this much. Negative: they have a credit. */
function leaseBalance(leaseId) {
  return db.prepare('SELECT COALESCE(SUM(debit_cents - credit_cents), 0) AS b FROM journal_lines WHERE lease_id = ? AND account_id = ?').get(leaseId, acct('ar')).b;
}

function openCharges(leaseId) {
  return db.prepare(`SELECT c.*, c.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0) AS remaining_cents
    FROM charges c WHERE c.lease_id = ? AND c.status = 'open' ORDER BY c.due_date, c.id`).all(leaseId);
}

/** Charges and payments in date order with a running balance (the resident ledger). */
function leaseLedger(leaseId) {
  const rows = [
    ...db.prepare("SELECT 'charge' AS type, id, due_date AS date, kind, description, amount_cents, status FROM charges WHERE lease_id = ?").all(leaseId),
    ...db.prepare("SELECT 'payment' AS type, id, received_on AS date, method AS kind, reference AS description, amount_cents, status FROM payments WHERE lease_id = ?").all(leaseId),
    ...db.prepare("SELECT 'credit' AS type, id, credit_date AS date, 'credit' AS kind, description, amount_cents, status FROM lease_credits WHERE lease_id = ?").all(leaseId),
  ].sort((a, b) => (a.date === b.date ? (a.type === b.type ? a.id - b.id : a.type === 'charge' ? -1 : 1) : a.date < b.date ? -1 : 1));
  let bal = 0;
  for (const r of rows) {
    const counts = r.type === 'charge' ? r.status !== 'void' : r.type === 'credit' ? r.status === 'active' : r.status === 'succeeded';
    if (counts) bal += r.type === 'charge' ? r.amount_cents : -r.amount_cents;
    r.counts = counts;
    r.balance_cents = bal;
    r.label = r.type === 'charge' ? chargeLabel(r.kind) : r.type === 'credit' ? 'Credit' : `Payment (${r.kind})`;
  }
  return rows;
}

// ----- automatic rent and late fees (run daily by the job scheduler) -----
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * Posts this month's rent for active leases, a few days before it is due
 * (POST_DAYS_BEFORE). Partial first and last months are prorated by day.
 */
function postRentCharges({ on = today(), daysBefore = 5 } = {}) {
  const [y, m] = on.split('-').map(Number);
  const period = on.slice(0, 7);
  const first = `${period}-01`;
  const last = `${period}-${String(daysIn(y, m)).padStart(2, '0')}`;
  const leases = db.prepare(`SELECT * FROM leases WHERE status IN ('active', 'notice') AND start_date <= ? AND (end_date IS NULL OR end_date >= ?)`).all(last, first);
  let posted = 0;
  for (const l of leases) {
    if (db.prepare("SELECT 1 FROM charges WHERE lease_id = ? AND kind = 'rent' AND period = ? AND status != 'void'").get(l.id, period)) continue;
    const dueDay = `${period}-${String(l.rent_due_day).padStart(2, '0')}`;
    const startsIn = l.start_date > first ? l.start_date : first;
    const endsIn = l.end_date && l.end_date < last ? l.end_date : last;
    const due = l.start_date > dueDay ? l.start_date : dueDay;
    const postFrom = new Date(Date.parse(`${due}T00:00:00Z`) - daysBefore * 86400000).toISOString().slice(0, 10);
    if (on < postFrom) continue;
    const days = (Date.parse(endsIn) - Date.parse(startsIn)) / 86400000 + 1;
    const full = days >= daysIn(y, m);
    const monthly = require('./commercial').rentForPeriod(l, first);
    const amount = full ? monthly : Math.round((monthly * days) / daysIn(y, m));
    if (amount <= 0) continue;
    try {
      createCharge({ lease_id: l.id, kind: 'rent', amount_cents: amount, due_date: due, period, description: full ? `Rent ${period}` : `Rent ${period} (prorated, ${days} days)` });
      posted++;
    } catch (e) {
      if (!/UNIQUE/.test(e.message)) throw e;
    }
  }
  return posted;
}

/** Late fee cap from a jurisdiction rule for the property's city or state, if one was entered. */
function lateFeeCapPct(property) {
  const r = db.prepare(`SELECT MIN(late_fee_cap_pct) AS cap FROM jurisdiction_rules WHERE topic = 'late_fee' AND late_fee_cap_pct IS NOT NULL
    AND (lower(jurisdiction) = lower(?) OR lower(jurisdiction) = lower(?) OR lower(jurisdiction) = lower(?))
    AND (effective_on IS NULL OR effective_on <= date('now'))`).get(property.city, property.state, `${property.city}, ${property.state}`);
  return r?.cap ?? null;
}

function applyLateFees({ on = today() } = {}) {
  const rows = db.prepare(`SELECT c.*, p.id AS property_id, p.city, p.state, p.late_fee_cents, p.late_fee_pct, p.late_fee_grace_days, l.rent_cents
    FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE c.kind = 'rent' AND c.status = 'open' AND (p.late_fee_cents > 0 OR p.late_fee_pct > 0)
      AND date(c.due_date, '+' || p.late_fee_grace_days || ' days') < ?
      AND NOT EXISTS (SELECT 1 FROM charges f WHERE f.parent_charge_id = c.id AND f.kind = 'late_fee' AND f.status != 'void')
      -- Rent covered by an active payment plan gets no late fee (lib/collections).
      AND NOT EXISTS (SELECT 1 FROM payment_plan_charges pc JOIN payment_plans pp ON pp.id = pc.plan_id WHERE pc.charge_id = c.id AND pp.status = 'active')`).all(on);
  let count = 0;
  for (const c of rows) {
    let fee = c.late_fee_cents + Math.round((c.rent_cents * c.late_fee_pct) / 100);
    const cap = lateFeeCapPct(c);
    if (cap !== null) fee = Math.min(fee, Math.round((c.rent_cents * cap) / 100));
    if (fee <= 0) continue;
    createCharge({ lease_id: c.lease_id, kind: 'late_fee', amount_cents: fee, due_date: on, parent_charge_id: c.id, description: `Late fee for rent due ${c.due_date}${cap !== null ? ` (capped at ${cap}% by local rule)` : ''}` });
    count++;
  }
  return count;
}

/** Open receivables bucketed by age, per lease. */
function arAging({ propertyIds = null, on = today() } = {}) {
  const where = propertyIds ? `AND u.property_id IN (${propertyIds.map(() => '?').join(',') || 'NULL'})` : '';
  const rows = db.prepare(`SELECT c.lease_id, u.property_id, p.name AS property_name, u.unit_number, c.due_date,
      c.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0) AS remaining
    FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE c.status = 'open' ${where}`).all(...(propertyIds || []));
  const by = new Map();
  for (const r of rows) {
    const age = Math.floor((Date.parse(on) - Date.parse(r.due_date)) / 86400000);
    const k = r.lease_id;
    if (!by.has(k)) by.set(k, { lease_id: k, property_id: r.property_id, property_name: r.property_name, unit_number: r.unit_number, current: 0, d30: 0, d60: 0, d90: 0, over90: 0, total: 0 });
    const b = by.get(k);
    const bucket = age <= 0 ? 'current' : age <= 30 ? 'd30' : age <= 60 ? 'd60' : age <= 90 ? 'd90' : 'over90';
    b[bucket] += r.remaining;
    b.total += r.remaining;
  }
  const out = [...by.values()].filter((b) => b.total > 0).sort((a, b) => b.total - a.total);
  for (const b of out) {
    const names = db.prepare("SELECT r.first_name || ' ' || r.last_name AS n FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? ORDER BY lr.role").all(b.lease_id);
    b.residents = names.map((x) => x.n).join(', ');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Payables
// ---------------------------------------------------------------------------
function getBill(id) { return db.prepare('SELECT * FROM bills WHERE id = ?').get(id); }

/** Moves a draft bill on: approval if a workflow rule asks for one, else approved. */
function submitBill(id, ax) {
  const bill = getBill(id);
  if (!bill) return null;
  if (bill.status !== 'draft') throw err400('Only draft bills can be submitted.');
  const workflows = require('./workflows');
  return tx(() => {
    const need = workflows.fire('bill.submitted', { entityType: 'bill', entity: bill, propertyId: bill.property_id, ax });
    if (need.approvals.length) {
      db.prepare("UPDATE bills SET status = 'pending_approval', updated_at = datetime('now') WHERE id = ?").run(id);
    } else {
      approveBill(id, ax, { viaRule: false });
    }
    return getBill(id);
  });
}

function approveBill(id, ax, { viaRule = true } = {}) {
  const bill = getBill(id);
  if (!['draft', 'pending_approval'].includes(bill.status)) throw err400('This bill is not waiting for approval.');
  tx(() => {
    db.prepare("UPDATE bills SET status = 'approved', approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(ax?.userId ?? null, id);
    post({
      date: bill.bill_date, memo: `Bill #${bill.id}${bill.invoice_number ? ` (invoice ${bill.invoice_number})` : ''}${bill.description ? ` · ${bill.description}` : ''}`,
      source_type: 'bill', source_id: bill.id, property_id: bill.property_id, userId: ax?.userId,
      lines: [{ account: bill.account_id, debit: bill.amount_cents, vendor_id: bill.vendor_id }, { account: 'ap', credit: bill.amount_cents, vendor_id: bill.vendor_id }],
    });
  });
  if (viaRule) require('./workflows').emit('bill.approved', { bill: getBill(id) });
  return getBill(id);
}

function rejectBill(id, ax) {
  const bill = getBill(id);
  if (bill.status !== 'pending_approval') throw err400('This bill is not waiting for approval.');
  db.prepare("UPDATE bills SET status = 'draft', updated_at = datetime('now') WHERE id = ?").run(id);
  return getBill(id);
}

function payBill(id, { paid_on = today(), method = 'ach', reference = '' } = {}, ax) {
  const bill = getBill(id);
  if (!bill) return null;
  if (bill.status !== 'approved') throw err400('Only approved bills can be paid.');
  if (!['ach', 'check', 'card', 'wire', 'cash', 'other'].includes(method)) throw err400('method: unknown payment method.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paid_on)) throw err400('paid on: must be a date.');
  tx(() => {
    db.prepare("UPDATE bills SET status = 'paid', paid_on = ?, payment_method = ?, payment_reference = ?, updated_at = datetime('now') WHERE id = ?")
      .run(paid_on, method, String(reference).slice(0, 120), id);
    post({
      date: paid_on, memo: `Paid bill #${bill.id}${reference ? ` (${reference})` : ''}`, source_type: 'bill_payment', source_id: bill.id, property_id: bill.property_id, userId: ax?.userId,
      lines: [{ account: 'ap', debit: bill.amount_cents, vendor_id: bill.vendor_id }, { account: 'cash', credit: bill.amount_cents, vendor_id: bill.vendor_id }],
    });
  });
  require('./workflows').emit('bill.paid', { bill: getBill(id) });
  return getBill(id);
}

function voidBill(id, ax) {
  const bill = getBill(id);
  if (!bill || bill.status === 'void') return bill;
  tx(() => {
    reverseAll('bill_payment', id, { userId: ax?.userId });
    reverseAll('bill', id, { userId: ax?.userId });
    db.prepare("UPDATE bills SET status = 'void', updated_at = datetime('now') WHERE id = ?").run(id);
    db.prepare("UPDATE approvals SET status = 'rejected', note = 'Bill voided', decided_at = datetime('now') WHERE entity_type = 'bill' AND entity_id = ? AND status = 'pending'").run(id);
  });
  return getBill(id);
}

// ---------------------------------------------------------------------------
// Banking
// ---------------------------------------------------------------------------
/** Minimal CSV parser (quotes, commas, CRLF). */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

function parseAmount(v) {
  let s = String(v || '').trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[()$,\s-]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  const cents = Number(w) * 100 + Number(f.padEnd(2, '0'));
  return neg ? -cents : cents;
}

function parseDate(v) {
  const s = String(v || '').trim();
  let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s))) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Imports a bank CSV. Recognises the usual headers: Date / Posted Date,
 * Description / Memo / Payee, Amount, or Debit + Credit, and Reference / Check
 * Number. Rows already imported are skipped (fingerprint).
 */
function importBankCsv(bankAccountId, csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw err400('The file has no transactions.');
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const find = (...names) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const iDate = find('posted date', 'posting date', 'transaction date', 'date');
  const iDesc = find('description', 'memo', 'payee', 'details', 'name');
  const iAmt = head.findIndex((h) => h === 'amount' || h.endsWith(' amount') || h === 'amt');
  const iDebit = find('debit', 'withdrawal');
  const iCredit = find('credit', 'deposit');
  const iRef = find('reference', 'check', 'ref');
  if (iDate < 0 || (iAmt < 0 && iDebit < 0 && iCredit < 0)) throw err400('Could not find Date and Amount (or Debit/Credit) columns in the header row.');
  const seen = new Map();
  let added = 0, skipped = 0, bad = 0;
  tx(() => {
    const ins = db.prepare(`INSERT INTO bank_transactions (bank_account_id, posted_on, description, amount_cents, reference, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (bank_account_id, fingerprint) DO NOTHING`);
    for (const r of rows.slice(1)) {
      const date = parseDate(r[iDate]);
      let amt = iAmt >= 0 ? parseAmount(r[iAmt]) : null;
      if (amt === null && (iDebit >= 0 || iCredit >= 0)) {
        const d = iDebit >= 0 ? parseAmount(r[iDebit]) : null;
        const c = iCredit >= 0 ? parseAmount(r[iCredit]) : null;
        amt = (c ? Math.abs(c) : 0) - (d ? Math.abs(d) : 0);
      }
      if (!date || !amt) { bad++; continue; }
      const desc = iDesc >= 0 ? String(r[iDesc] || '').trim().slice(0, 300) : '';
      const ref = iRef >= 0 ? String(r[iRef] || '').trim().slice(0, 120) : '';
      const base = `${date}|${amt}|${desc}|${ref}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      const fp = crypto.createHash('sha256').update(`${base}|${n}`).digest('hex');
      if (ins.run(bankAccountId, date, desc, amt, ref, fp).changes) added++; else skipped++;
    }
  });
  const matched = autoMatch(bankAccountId);
  return { added, skipped, bad, matched };
}

/** Matches unmatched bank lines to payments (deposits) and paid bills (withdrawals) with the same amount within 5 days. */
function autoMatch(bankAccountId) {
  const acctRow = db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(bankAccountId);
  const prop = acctRow?.property_id;
  const txs = db.prepare("SELECT * FROM bank_transactions WHERE bank_account_id = ? AND status = 'unmatched'").all(bankAccountId);
  let matched = 0;
  const taken = (type, id) => db.prepare("SELECT 1 FROM bank_transactions WHERE match_type = ? AND match_id = ?").get(type, id);
  for (const t of txs) {
    let cands;
    if (t.amount_cents > 0) {
      cands = db.prepare(`SELECT p.id FROM payments p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id
        WHERE p.status = 'succeeded' AND p.amount_cents = ? AND abs(julianday(p.received_on) - julianday(?)) <= 5 ${prop ? 'AND u.property_id = ?' : ''}`)
        .all(...[t.amount_cents, t.posted_on, ...(prop ? [prop] : [])]).filter((c) => !taken('payment', c.id));
      if (cands.length === 1) { setMatch(t.id, 'payment', cands[0].id); matched++; }
    } else {
      cands = db.prepare(`SELECT id FROM bills WHERE status = 'paid' AND amount_cents = ? AND abs(julianday(paid_on) - julianday(?)) <= 5 ${prop ? 'AND property_id = ?' : ''}`)
        .all(...[-t.amount_cents, t.posted_on, ...(prop ? [prop] : [])]).filter((c) => !taken('bill', c.id));
      if (cands.length === 1) { setMatch(t.id, 'bill', cands[0].id); matched++; }
    }
  }
  return matched;
}

function setMatch(txId, type, id) {
  db.prepare("UPDATE bank_transactions SET status = 'matched', match_type = ?, match_id = ? WHERE id = ?").run(type, id, txId);
}
function unmatch(txId) {
  db.prepare("UPDATE bank_transactions SET status = 'unmatched', match_type = NULL, match_id = NULL WHERE id = ? AND reconciliation_id IS NULL").run(txId);
}
function ignoreTx(txId) {
  db.prepare("UPDATE bank_transactions SET status = 'ignored', match_type = NULL, match_id = NULL WHERE id = ? AND reconciliation_id IS NULL").run(txId);
}

/** Ledger cash balance for a bank account (its property, or all, up to a date). */
function bookBalance(bankAccount, asOf = today()) {
  const params = [bankAccount.gl_account_id, asOf];
  let where = '';
  if (bankAccount.property_id) { where = 'AND l.property_id = ?'; params.push(bankAccount.property_id); }
  return db.prepare(`SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) AS b FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
    WHERE l.account_id = ? AND e.entry_date <= ? ${where}`).get(...params).b;
}

/** A reconciliation's working view: cleared lines, book balance, difference. */
function reconciliationView(recId) {
  const rec = db.prepare('SELECT * FROM reconciliations WHERE id = ?').get(recId);
  if (!rec) return null;
  const bank = db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(rec.bank_account_id);
  const lines = db.prepare(`SELECT * FROM bank_transactions WHERE bank_account_id = ? AND posted_on <= ?
      AND (reconciliation_id IS NULL OR reconciliation_id = ?) AND status != 'ignored' ORDER BY posted_on, id`).all(bank.id, rec.statement_date, rec.id);
  const prior = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM bank_transactions WHERE bank_account_id = ? AND reconciliation_id IS NOT NULL AND reconciliation_id != ?").get(bank.id, rec.id).s;
  const matchedSum = lines.filter((l) => l.status === 'matched').reduce((s, l) => s + l.amount_cents, 0);
  const book = bookBalance(bank, rec.statement_date);
  const unmatched = lines.filter((l) => l.status === 'unmatched');
  return {
    rec, bank, lines, unmatched,
    cleared_balance_cents: prior + matchedSum,
    book_balance_cents: book,
    // Difference between the bank's statement and what the books say.
    difference_cents: rec.statement_balance_cents - book,
    can_close: unmatched.length === 0 && rec.statement_balance_cents === book && rec.status === 'open',
  };
}

function closeReconciliation(recId, ax) {
  const v = reconciliationView(recId);
  if (!v) return null;
  if (!v.can_close) throw err400('The statement balance must equal the book balance and every line must be matched or ignored before closing.');
  tx(() => {
    db.prepare("UPDATE bank_transactions SET reconciliation_id = ? WHERE bank_account_id = ? AND posted_on <= ? AND reconciliation_id IS NULL AND status = 'matched'").run(recId, v.bank.id, v.rec.statement_date);
    db.prepare("UPDATE reconciliations SET status = 'closed', cleared_balance_cents = ?, closed_by = ?, closed_at = datetime('now') WHERE id = ?").run(v.cleared_balance_cents, ax?.userId ?? null, recId);
  });
  return reconciliationView(recId);
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------
/** Income statement (accrual) by account for properties and a date range. */
function incomeStatement({ propertyIds, from, to }) {
  const ph = propertyIds.map(() => '?').join(',') || 'NULL';
  const rows = db.prepare(`SELECT a.id, a.code, a.name, a.type, SUM(l.credit_cents - l.debit_cents) AS net
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE a.type IN ('income', 'expense') AND e.entry_date BETWEEN ? AND ? AND l.property_id IN (${ph})
    GROUP BY a.id ORDER BY a.code`).all(from, to, ...propertyIds);
  const income = rows.filter((r) => r.type === 'income').map((r) => ({ ...r, amount_cents: r.net }));
  const expenses = rows.filter((r) => r.type === 'expense').map((r) => ({ ...r, amount_cents: -r.net }));
  const ti = income.reduce((s, r) => s + r.amount_cents, 0);
  const te = expenses.reduce((s, r) => s + r.amount_cents, 0);
  return { income, expenses, total_income_cents: ti, total_expenses_cents: te, net_cents: ti - te };
}

/** Trial balance: every account's balance up to a date (debits = credits when the books are right). */
function trialBalance({ propertyIds = null, asOf = today() } = {}) {
  const where = propertyIds ? `AND l.property_id IN (${propertyIds.map(() => '?').join(',') || 'NULL'})` : '';
  return db.prepare(`SELECT a.code, a.name, a.type, SUM(l.debit_cents) AS debits, SUM(l.credit_cents) AS credits
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.entry_date <= ? ${where} GROUP BY a.id ORDER BY a.code`).all(asOf, ...(propertyIds || []));
}

const monthBounds = (period) => {
  const [y, m] = period.split('-').map(Number);
  return { from: `${period}-01`, to: `${period}-${String(daysIn(y, m)).padStart(2, '0')}` };
};

/**
 * Owner statement for a month (cash basis): rent and other money received,
 * bills paid, the management fee, the owner's share by ownership percentage,
 * and the suggested distribution after the property's reserve.
 */
function ownerStatement(ownerId, period) {
  const owner = db.prepare('SELECT * FROM owners WHERE id = ?').get(ownerId);
  if (!owner || !/^\d{4}-\d{2}$/.test(period)) return null;
  const { from, to } = monthBounds(period);
  const props = db.prepare('SELECT p.*, po.ownership_pct FROM property_ownerships po JOIN properties p ON p.id = po.property_id WHERE po.owner_id = ? ORDER BY p.name').all(ownerId);
  const out = [];
  for (const p of props) {
    const receipts = db.prepare(`SELECT COALESCE(SUM(p2.amount_cents), 0) AS s FROM payments p2 JOIN leases l ON l.id = p2.lease_id JOIN units u ON u.id = l.unit_id
      WHERE u.property_id = ? AND p2.status = 'succeeded' AND p2.received_on BETWEEN ? AND ?`).get(p.id, from, to).s;
    const expenses = db.prepare(`SELECT a.code, a.name, SUM(b.amount_cents) AS amount_cents FROM bills b JOIN gl_accounts a ON a.id = b.account_id
      WHERE b.property_id = ? AND b.status = 'paid' AND b.paid_on BETWEEN ? AND ? GROUP BY a.id ORDER BY a.code`).all(p.id, from, to);
    const paidOut = expenses.reduce((s, e) => s + e.amount_cents, 0);
    const fee = Math.round((receipts * p.management_fee_pct) / 100);
    const net = receipts - paidOut - fee;
    const share = Math.round((net * p.ownership_pct) / 100);
    const reserveShare = Math.round((p.reserve_cents * p.ownership_pct) / 100);
    const distributed = db.prepare(`SELECT COALESCE(SUM(l.debit_cents), 0) AS s FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE e.source_type = 'distribution' AND e.source_id = ? AND l.property_id = ? AND l.account_id = ? AND e.memo LIKE ?`).get(ownerId, p.id, acct('distributions'), `%${period}%`).s;
    const contributed = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM owner_contributions WHERE owner_id = ? AND property_id = ? AND status = 'recorded' AND received_on BETWEEN ? AND ?").get(ownerId, p.id, from, to).s;
    out.push({
      contributions_cents: contributed,
      property: { id: p.id, name: p.name, ownership_pct: p.ownership_pct, management_fee_pct: p.management_fee_pct },
      receipts_cents: receipts, expenses, expenses_cents: paidOut, management_fee_cents: fee, net_cents: net,
      owner_share_cents: share, reserve_cents: reserveShare, suggested_distribution_cents: Math.max(0, share - reserveShare), distributed_cents: distributed,
    });
  }
  const sum = (k) => out.reduce((s, r) => s + r[k], 0);
  return {
    owner, period, from, to, properties: out,
    totals: { receipts_cents: sum('receipts_cents'), expenses_cents: sum('expenses_cents'), management_fee_cents: sum('management_fee_cents'), owner_share_cents: sum('owner_share_cents'), suggested_distribution_cents: sum('suggested_distribution_cents'), distributed_cents: sum('distributed_cents'), contributions_cents: sum('contributions_cents') },
    contributions: contributionsFor({ ownerId, from, to, includeVoid: true }),
  };
}

/** Records the management fee and an owner distribution for one property and month. */
function recordDistribution({ ownerId, propertyId, period, amount_cents, feeCents = 0 }, ax) {
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw err400('amount: must be more than zero.');
  return tx(() => {
    if (feeCents > 0 && !db.prepare("SELECT 1 FROM journal_entries WHERE source_type = 'mgmt_fee' AND property_id = ? AND memo LIKE ?").get(propertyId, `%${period}%`)) {
      post({ memo: `Management fee ${period}`, source_type: 'mgmt_fee', source_id: propertyId, property_id: propertyId, userId: ax?.userId,
        lines: [{ account: 'mgmt_fees', debit: feeCents }, { account: 'cash', credit: feeCents }] });
    }
    return post({ memo: `Owner distribution ${period}`, source_type: 'distribution', source_id: ownerId, property_id: propertyId, userId: ax?.userId,
      lines: [{ account: 'distributions', debit: amount_cents }, { account: 'cash', credit: amount_cents }] });
  });
}

// ---------------------------------------------------------------------------
// Owner contributions (money in from owners) and the cash flow statement
// ---------------------------------------------------------------------------
const CONTRIB_METHODS = ['ach', 'wire', 'check', 'card', 'other'];

/** Records money an owner put into a property: cash in, owner contributions (equity). */
function recordContribution({ owner_id, property_id, amount_cents, received_on = today(), method = 'ach', reference = '', purpose = '' }, userId = null) {
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw err400('amount: must be more than zero.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(received_on)) || Number.isNaN(Date.parse(`${received_on}T00:00:00Z`))) throw err400('received on: must be a date (YYYY-MM-DD).');
  if (received_on > today()) throw err400('received on: cannot be in the future.');
  if (!CONTRIB_METHODS.includes(method)) throw err400('method: choose ACH, wire, check, card or other.');
  const owns = db.prepare('SELECT 1 FROM property_ownerships WHERE owner_id = ? AND property_id = ?').get(owner_id, property_id);
  if (!owns) throw err400('owner: does not own this property.');
  const prop = db.prepare('SELECT name FROM properties WHERE id = ?').get(property_id);
  const owner = db.prepare('SELECT name FROM owners WHERE id = ?').get(owner_id);
  return tx(() => {
    const { id } = db.prepare(`INSERT INTO owner_contributions (owner_id, property_id, amount_cents, received_on, method, reference, purpose, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(owner_id, property_id, amount_cents, received_on, method, String(reference).slice(0, 80), String(purpose).slice(0, 300), userId);
    post({ date: received_on, memo: `Owner contribution · ${owner.name} · ${prop.name}${purpose ? ` · ${String(purpose).slice(0, 100)}` : ''}`,
      source_type: 'contribution', source_id: id, property_id, userId,
      lines: [{ account: 'cash', debit: amount_cents }, { account: 'contributions', credit: amount_cents }] });
    return id;
  });
}

function voidContribution(id, userId = null) {
  const c = db.prepare('SELECT * FROM owner_contributions WHERE id = ?').get(id);
  if (!c) return null;
  if (c.status === 'void') return c;
  tx(() => {
    db.prepare("UPDATE owner_contributions SET status = 'void', voided_at = datetime('now') WHERE id = ?").run(id);
    reverseAll('contribution', id, { userId, memo: `Void owner contribution #${id}` });
  });
  return db.prepare('SELECT * FROM owner_contributions WHERE id = ?').get(id);
}

const contributionsFor = ({ ownerId = null, propertyIds = null, from = '0000-01-01', to = '9999-12-31', includeVoid = false } = {}) => {
  const where = ['c.received_on BETWEEN ? AND ?'];
  const params = [from, to];
  if (ownerId) { where.push('c.owner_id = ?'); params.push(ownerId); }
  if (propertyIds) { where.push(`c.property_id IN (${propertyIds.map(() => '?').join(',') || 'NULL'})`); params.push(...propertyIds); }
  if (!includeVoid) where.push("c.status = 'recorded'");
  return db.prepare(`SELECT c.*, o.name AS owner_name, p.name AS property_name FROM owner_contributions c JOIN owners o ON o.id = c.owner_id JOIN properties p ON p.id = c.property_id
    WHERE ${where.join(' AND ')} ORDER BY c.received_on DESC, c.id DESC`).all(...params);
};

/** Accounts that hold cash: operating cash, undeposited funds and every bank account's ledger account. */
const cashAccountIds = () => db.prepare("SELECT id FROM gl_accounts WHERE system_key IN ('cash', 'undeposited') OR id IN (SELECT gl_account_id FROM bank_accounts)").all().map((r) => r.id);

// Which part of the cash flow statement an account's movements belong to.
function cashFlowSection(a) {
  if (a.system_key === 'capex') return 'investing';
  if (a.type === 'equity' || ['loan', 'mortgage'].includes(a.system_key)) return 'financing';
  if (a.type === 'asset' && !['ar', 'prepaid_expense'].includes(a.system_key)) return 'investing';
  return 'operating';
}

/**
 * Cash flow statement (direct method) for properties and a date range: every
 * movement of cash, grouped by the account on the other side of the entry.
 * Opening cash + net change = closing cash, by construction.
 */
function cashFlow({ propertyIds, from, to }) {
  const cashIds = cashAccountIds();
  const ph = propertyIds.map(() => '?').join(',') || 'NULL';
  const ch = cashIds.map(() => '?').join(',') || 'NULL';
  const balance = (before) => db.prepare(`SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) AS s FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
    WHERE l.account_id IN (${ch}) AND l.property_id IN (${ph}) AND e.entry_date < ?`).get(...cashIds, ...propertyIds, before).s;
  const opening = balance(from);
  const next = new Date(`${to}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  const closing = balance(next.toISOString().slice(0, 10));
  // The non-cash side of entries that moved cash: credit - debit is the cash it brought in.
  const rows = db.prepare(`SELECT a.id, a.code, a.name, a.type, a.system_key, SUM(l.credit_cents - l.debit_cents) AS amount_cents
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.entry_date BETWEEN ? AND ? AND l.property_id IN (${ph}) AND l.account_id NOT IN (${ch})
      AND e.id IN (SELECT entry_id FROM journal_lines WHERE account_id IN (${ch}))
    GROUP BY a.id HAVING amount_cents != 0 ORDER BY a.code`).all(from, to, ...propertyIds, ...cashIds, ...cashIds);
  const sections = { operating: [], investing: [], financing: [] };
  for (const r of rows) sections[cashFlowSection(r)].push(r);
  const total = (k) => sections[k].reduce((s, r) => s + r.amount_cents, 0);
  const totals = { operating: total('operating'), investing: total('investing'), financing: total('financing') };
  const net = totals.operating + totals.investing + totals.financing;
  return { from, to, opening_cents: opening, closing_cents: closing, net_change_cents: net, sections, totals, reconciles: opening + net === closing };
}

/** 1099-NEC candidates: vendors paid at or above the IRS threshold in a calendar year. */
function vendor1099(year, { propertyIds = null } = {}) {
  // Threshold: $600 for payments through 2025; $2,000 from 2026 (One Big Beautiful
  // Bill Act). Confirm with your tax adviser; override with the threshold option.
  const threshold = year >= 2026 ? 200000 : 60000;
  const where = propertyIds ? `AND b.property_id IN (${propertyIds.map(() => '?').join(',') || 'NULL'})` : '';
  const rows = db.prepare(`SELECT v.id, v.company_name, v.email, v.w9_on_file, SUM(b.amount_cents) AS paid_cents, COUNT(*) AS bills
    FROM bills b JOIN vendors v ON v.id = b.vendor_id WHERE b.status = 'paid' AND substr(b.paid_on, 1, 4) = ? ${where}
    GROUP BY v.id ORDER BY paid_cents DESC`).all(String(year), ...(propertyIds || []));
  return { year, threshold_cents: threshold, vendors: rows.map((r) => ({ ...r, reportable: r.paid_cents >= threshold })) };
}

/** Budget against actual (accrual) by account for a property and a year. */
function budgetVsActual(propertyId, year) {
  const budgets = db.prepare(`SELECT b.account_id, a.code, a.name, a.type, SUM(b.amount_cents) AS budget FROM budgets b JOIN gl_accounts a ON a.id = b.account_id
    WHERE b.property_id = ? AND substr(b.period, 1, 4) = ? GROUP BY b.account_id`).all(propertyId, String(year));
  const actual = incomeStatement({ propertyIds: [propertyId], from: `${year}-01-01`, to: `${year}-12-31` });
  const actualBy = new Map([...actual.income, ...actual.expenses].map((r) => [r.id, r]));
  const ids = new Set([...budgets.map((b) => b.account_id), ...actualBy.keys()]);
  return [...ids].map((id) => {
    const b = budgets.find((x) => x.account_id === id);
    const a = actualBy.get(id);
    const row = { account_id: id, code: b?.code || a?.code, name: b?.name || a?.name, type: b?.type || a?.type, budget_cents: b?.budget || 0, actual_cents: a?.amount_cents || 0 };
    row.variance_cents = row.type === 'income' ? row.actual_cents - row.budget_cents : row.budget_cents - row.actual_cents;
    return row;
  }).sort((x, y) => String(x.code).localeCompare(String(y.code)));
}

module.exports = {
  tx, acct, accounts, post, reverse, reverseAll, liveEntries, entryLines,
  recordContribution, voidContribution, contributionsFor, cashFlow, cashAccountIds, CONTRIB_METHODS,
  createCharge, voidCharge, createCredit, voidCredit, syncPayment, allocateLease, leaseBalance, openCharges, leaseLedger, chargeLabel, leaseContext,
  postRentCharges, applyLateFees, lateFeeCapPct, arAging,
  getBill, submitBill, approveBill, rejectBill, payBill, voidBill,
  parseCsv, importBankCsv, autoMatch, setMatch, unmatch, ignoreTx, bookBalance, reconciliationView, closeReconciliation,
  incomeStatement, trialBalance, ownerStatement, recordDistribution, vendor1099, budgetVsActual, monthBounds, today,
};
