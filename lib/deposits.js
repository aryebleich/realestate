'use strict';
// Move-in / move-out condition reports and security deposit returns.
//
// Condition reports: move-in and move-out inspections already exist
// (lib/maintenance). Here the tenant reviews a completed one in the portal and
// signs it, with a note on anything they disagree with, so both sides agree on
// the unit's condition before the deposit is ever discussed. The move-out
// checklist shows each item's move-in condition beside it.
//
// Deposit statements: after move-out, staff list the deductions (cleaning,
// damage beyond normal wear and tear), each optionally tied to a move-out
// inspection item. Finalizing posts:
//   1. a charge for each deduction (receivable, other income);
//   2. a credit from the deposit held (deposits liability) against the
//      tenant's balance, up to what they owe;
// so whatever is left of the deposit is the refund, and anything the deposit
// did not cover stays on the tenant's balance. Recording the refund as paid
// moves it out of the deposits liability and out of cash. Every step is a
// balanced journal entry and can be undone (void).
//
// What may be deducted, the deadline to return the deposit, interest on
// deposits and how the statement must be delivered depend on state and city
// law (needs attorney review): the pages say so rather than checking them.

const { db } = require('../db');
const accounting = require('./accounting');
const notify = require('./notify');

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const LEGAL_NOTE = 'What can be deducted, the deadline to return the deposit, interest on deposits and how this statement must be sent depend on state and city law (needs attorney review).';
const REFUND_METHODS = ['check', 'ach', 'cash', 'other'];

// ---------------------------------------------------------------------------
// Condition reports
// ---------------------------------------------------------------------------
const leaseUsers = (leaseId) => db.prepare(`SELECT r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? AND lr.role IN ('primary', 'co_tenant') AND r.user_id IS NOT NULL`).all(leaseId).map((x) => x.user_id);

/** Completed move-in / move-out inspections of the units a resident user lives in (or lived in), newest first. */
function reportsForResident(userId) {
  return db.prepare(`SELECT i.*, u.unit_number, p.name AS property_name FROM inspections i
    JOIN units u ON u.id = i.unit_id JOIN properties p ON p.id = i.property_id
    WHERE i.kind IN ('move_in', 'move_out') AND i.status = 'completed' AND i.unit_id IN (
      SELECT l.unit_id FROM leases l JOIN lease_residents lr ON lr.lease_id = l.id JOIN residents r ON r.id = lr.resident_id
      WHERE r.user_id = ? AND lr.role IN ('primary', 'co_tenant') AND (l.end_date IS NULL OR l.end_date >= i.scheduled_on) AND l.start_date <= date(i.scheduled_on, '+60 days'))
    ORDER BY i.scheduled_on DESC, i.id DESC`).all(userId);
}

/** The tenant signs a completed move-in or move-out report (once), with an optional note on what they disagree with. */
function signReport(userId, inspectionId, { signed_name, note = '' }) {
  const insp = reportsForResident(userId).find((i) => i.id === inspectionId);
  if (!insp) return null;
  if (insp.tenant_signed_at) throw bad('This report was already signed.');
  const name = String(signed_name || '').trim();
  const me = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId);
  if (name.length < 2) throw bad('Type your full name to sign.');
  db.prepare("UPDATE inspections SET tenant_signed_at = datetime('now'), tenant_signed_by = ?, tenant_signed_name = ?, tenant_note = ?, updated_at = datetime('now') WHERE id = ?")
    .run(userId, name.slice(0, 120), String(note || '').trim().slice(0, 2000) || null, inspectionId);
  if (insp.created_by && insp.created_by !== userId) {
    notify.notify(insp.created_by, {
      kind: 'condition_report_signed', title: `${insp.kind === 'move_in' ? 'Move-in' : 'Move-out'} report signed: ${insp.property_name} unit ${insp.unit_number}`,
      body: `${me?.display_name || name} signed the report.${note ? `\nTheir note: ${String(note).slice(0, 500)}` : ''}`, link: `/app/inspections/${inspectionId}/checklist`, dedupeKey: `insp:${inspectionId}:signed`,
    });
  }
  return db.prepare('SELECT * FROM inspections WHERE id = ?').get(inspectionId);
}

/** The completed move-in inspection of the same unit before a move-out one: { item key -> condition, notes }. */
function moveInFor(insp) {
  if (!insp || insp.kind !== 'move_out' || !insp.unit_id) return null;
  const mi = db.prepare(`SELECT * FROM inspections WHERE unit_id = ? AND kind = 'move_in' AND status = 'completed' AND id != ? AND scheduled_on <= ?
    ORDER BY scheduled_on DESC, id DESC LIMIT 1`).get(insp.unit_id, insp.id, insp.scheduled_on);
  if (!mi) return null;
  const items = new Map(db.prepare('SELECT area, item, condition, notes FROM inspection_items WHERE inspection_id = ?').all(mi.id).map((x) => [`${x.area}\u0000${x.item}`, x]));
  return { inspection: mi, at: (it) => items.get(`${it.area}\u0000${it.item}`) || null };
}

// ---------------------------------------------------------------------------
// Deposit statements
// ---------------------------------------------------------------------------
/** This lease and the leases it renewed (the deposit carries over on renewal). */
function leaseChain(leaseId) {
  const ids = [leaseId];
  let cur = leaseId;
  for (let n = 0; n < 50; n++) {
    const prev = db.prepare("SELECT lease_id FROM lease_renewals WHERE new_lease_id = ? AND status = 'accepted'").get(cur);
    if (!prev || ids.includes(prev.lease_id)) break;
    ids.push(prev.lease_id); cur = prev.lease_id;
  }
  return ids;
}

/** Deposit held for a tenancy: the security deposits liability on the lease and the leases it renewed. */
function held(leaseId) {
  const ids = leaseChain(leaseId);
  return db.prepare(`SELECT COALESCE(SUM(credit_cents - debit_cents), 0) AS b FROM journal_lines WHERE account_id = ? AND lease_id IN (${ids.map(() => '?').join(',')})`)
    .get(accounting.acct('deposits'), ...ids).b;
}

const get = (id) => db.prepare('SELECT * FROM deposit_statements WHERE id = ?').get(id);
const deductions = (id) => db.prepare('SELECT * FROM deposit_deductions WHERE statement_id = ? ORDER BY position, id').all(id);

/** What the statement would come to now (draft) or came to (final). */
function figures(st) {
  const ded = deductions(st.id);
  if (st.status !== 'draft') return { held: st.held_cents, deductions: st.deductions_cents, applied: st.applied_cents, refund: st.refund_cents, owed: st.owed_cents, items: ded, unpaid: Math.max(0, st.applied_cents + st.owed_cents - st.deductions_cents) };
  const h = Math.max(0, held(st.lease_id));
  const total = ded.reduce((s, d) => s + d.amount_cents, 0);
  const balance = Math.max(0, accounting.leaseBalance(st.lease_id));
  const due = balance + total;
  const applied = Math.min(h, due);
  return { held: h, deductions: total, unpaid: balance, applied, refund: h - applied, owed: due - applied, items: ded };
}

function rules(d, row) {
  const errors = [];
  if (!row && d.lease_id) {
    const l = db.prepare('SELECT status FROM leases WHERE id = ?').get(d.lease_id);
    if (l && !['active', 'notice', 'ended'].includes(l.status)) errors.push('lease: deposit statements are for current or ended leases.');
    if (db.prepare("SELECT 1 FROM deposit_statements WHERE lease_id = ? AND status != 'void'").get(d.lease_id)) errors.push('lease: already has a deposit statement. Open it from the lease.');
  }
  if (d.inspection_id) {
    const i = db.prepare('SELECT kind, unit_id FROM inspections WHERE id = ?').get(d.inspection_id);
    const lu = db.prepare('SELECT unit_id FROM leases WHERE id = ?').get(d.lease_id || row?.lease_id);
    if (!i || i.kind !== 'move_out' || (lu && i.unit_id !== lu.unit_id)) errors.push('move-out inspection: choose a move-out inspection of this unit.');
  }
  return errors;
}

const mustDraft = (st) => { if (st.status !== 'draft') throw bad('This statement is final. Void it to change it.'); };

function addDeduction(id, { description, amount_cents, inspection_item_id = null }) {
  const st = get(id); if (!st) return null;
  mustDraft(st);
  const desc = String(description || '').trim();
  if (!desc) throw bad('Describe the deduction.');
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) throw bad('Amount: must be more than zero.');
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM deposit_deductions WHERE statement_id = ?').get(id).p;
  db.prepare('INSERT INTO deposit_deductions (statement_id, inspection_item_id, description, amount_cents, position) VALUES (?, ?, ?, ?, ?)').run(id, inspection_item_id, desc.slice(0, 300), amount_cents, pos);
  return deductions(id);
}

function removeDeduction(id, dedId) {
  const st = get(id); if (!st) return null;
  mustDraft(st);
  db.prepare('DELETE FROM deposit_deductions WHERE id = ? AND statement_id = ?').run(dedId, id);
  return deductions(id);
}

/** Move-out items marked poor or damaged that are not on the statement yet (to add with an amount). */
function suggestions(st) {
  if (!st.inspection_id) return [];
  const used = new Set(deductions(st.id).map((d) => d.inspection_item_id).filter(Boolean));
  const mo = db.prepare('SELECT * FROM inspections WHERE id = ?').get(st.inspection_id);
  const before = moveInFor(mo);
  return db.prepare("SELECT * FROM inspection_items WHERE inspection_id = ? AND condition IN ('poor', 'damaged') ORDER BY position, id").all(st.inspection_id)
    .filter((it) => !used.has(it.id))
    .map((it) => ({ ...it, move_in: before ? before.at(it) : null }));
}

/** Posts the deductions and applies the deposit; the statement is then fixed. */
function finalize(id, userId = null) {
  const st = get(id); if (!st) return null;
  mustDraft(st);
  const ctx = accounting.leaseContext(st.lease_id);
  const date = today();
  return accounting.tx(() => {
    for (const d of deductions(id)) {
      const chargeId = accounting.createCharge({ lease_id: st.lease_id, kind: 'other', amount_cents: d.amount_cents, due_date: date, description: `Deposit deduction: ${d.description}`.slice(0, 200) }, userId);
      db.prepare('UPDATE deposit_deductions SET charge_id = ? WHERE id = ?').run(chargeId, d.id);
    }
    const f = figures(st); // deductions are now on the balance, so recompute from the ledger
    const h = Math.max(0, held(st.lease_id));
    const due = Math.max(0, accounting.leaseBalance(st.lease_id));
    const applied = Math.min(h, due);
    let creditId = null;
    if (applied > 0) creditId = accounting.createCredit({ lease_id: st.lease_id, amount_cents: applied, credit_date: date, description: 'Security deposit applied (deposit statement)', account_key: 'deposits', source_type: 'deposit_statement', source_id: id }, userId);
    db.prepare(`UPDATE deposit_statements SET status = 'final', held_cents = ?, deductions_cents = ?, applied_cents = ?, refund_cents = ?, owed_cents = ?, credit_id = ?,
      finalized_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(h, f.deductions, applied, h - applied, due - applied, creditId, id);
    for (const uid of leaseUsers(st.lease_id)) {
      notify.notify(uid, {
        kind: 'deposit_statement', title: 'Your security deposit statement',
        body: `${ctx.property_name}, unit ${ctx.unit_number}\nDeposit held: ${usd(h)}\nDeductions: ${usd(f.deductions)}\n${h - applied > 0 ? `Refund to you: ${usd(h - applied)}` : ''}${due - applied > 0 ? `Still owed: ${usd(due - applied)}` : ''}`.trim(),
        link: `/app/portal/deposit/${id}`, dedupeKey: `deposit:${id}:final`, email: true,
      });
    }
    return get(id);
  });
}

/** Records the refund as paid: out of the deposits liability and out of operating cash. */
function payRefund(id, { paid_on = today(), method = 'check', reference = '' } = {}, userId = null) {
  const st = get(id); if (!st) return null;
  if (st.status !== 'final') throw bad(st.status === 'refunded' ? 'The refund was already recorded.' : 'Finalize the statement first.');
  if (!(st.refund_cents > 0)) throw bad('There is no refund on this statement.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paid_on))) throw bad('Paid on: must be a date.');
  if (!REFUND_METHODS.includes(method)) throw bad('Method: choose check, bank transfer, cash or other.');
  const ctx = accounting.leaseContext(st.lease_id);
  return accounting.tx(() => {
    const entry = accounting.post({
      date: paid_on, memo: `Security deposit refund · ${ctx.property_name} unit ${ctx.unit_number}${reference ? ` · ${reference}` : ''}`,
      source_type: 'deposit_refund', source_id: id, property_id: ctx.property_id, userId,
      lines: [{ account: 'deposits', debit: st.refund_cents, lease_id: st.lease_id }, { account: 'cash', credit: st.refund_cents }],
    });
    db.prepare("UPDATE deposit_statements SET status = 'refunded', refund_paid_on = ?, refund_method = ?, refund_reference = ?, refund_entry_id = ?, updated_at = datetime('now') WHERE id = ?")
      .run(paid_on, method, String(reference || '').slice(0, 120) || null, entry, id);
    return get(id);
  });
}

/** Undoes a final (or refunded) statement: the refund, the deposit credit and the deduction charges are reversed. */
function voidStatement(id, userId = null) {
  const st = get(id); if (!st) return null;
  if (st.status === 'void') return st;
  return accounting.tx(() => {
    if (st.refund_entry_id) accounting.reverseAll('deposit_refund', id, { userId });
    if (st.credit_id) accounting.voidCredit(st.credit_id, userId);
    for (const d of deductions(id)) if (d.charge_id) accounting.voidCharge(d.charge_id, userId);
    db.prepare("UPDATE deposit_statements SET status = 'void', updated_at = datetime('now') WHERE id = ?").run(id);
    return get(id);
  });
}

const forLease = (leaseId) => db.prepare("SELECT * FROM deposit_statements WHERE lease_id = ? AND status != 'void' ORDER BY id DESC").get(leaseId);
/** Final statements a resident user can see in the portal. */
const forResident = (userId) => db.prepare(`SELECT s.*, u.unit_number, p.name AS property_name FROM deposit_statements s JOIN leases l ON l.id = s.lease_id
  JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
  WHERE s.status IN ('final', 'refunded') AND s.lease_id IN (SELECT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ? AND lr.role IN ('primary', 'co_tenant'))
  ORDER BY s.id DESC`).all(userId);

const usd = (c) => `$${((c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

module.exports = {
  LEGAL_NOTE, REFUND_METHODS, reportsForResident, signReport, moveInFor, leaseChain, held, get, deductions, figures, rules,
  addDeduction, removeDeduction, suggestions, finalize, payRefund, voidStatement, forLease, forResident, usd,
};
