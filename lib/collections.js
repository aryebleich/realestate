'use strict';
// Tenant debt collection.
//
// A collection case follows one lease's past-due balance: stage (new,
// contacted, promise to pay, payment plan, notice, agency, legal), the next
// action and who does it, a timeline of contacts and notes, and an outcome.
//
// A payment plan covers the charges that are open when it starts. Payments
// already go to the oldest charges first, so the plan's progress is what has
// been paid off those charges. Installments are checked against the running
// total due (with grace days): paid, partly paid, due or missed. Late fees are
// not added to rent covered by an active plan (lib/accounting applyLateFees).
//
// A write-off is a lease credit to the Bad debt expense account: Dr Bad debt,
// Cr Accounts receivable. Voiding it reverses the entry.
//
// Access follows the "Accounting" staff section for the lease's property:
// view to read, edit to change. Residents read their own plans in the portal.

const { db } = require('../db');
const R = require('./resources');
const accounting = require('./accounting');
const notify = require('./notify');

const STAGES = ['new', 'contacted', 'promise', 'plan', 'notice', 'agency', 'legal'];
const STAGE_LABEL = { new: 'New', contacted: 'Contacted', promise: 'Promise to pay', plan: 'Payment plan', notice: 'Demand notice', agency: 'Collection agency', legal: 'Legal' };
const OUTCOMES = ['paid', 'plan_completed', 'settled', 'written_off', 'other'];
const OUTCOME_LABEL = { paid: 'Paid in full', plan_completed: 'Plan completed', settled: 'Settled', written_off: 'Written off', other: 'Other' };
const CONTACT_KINDS = ['note', 'call', 'email', 'text', 'visit'];
const FREQUENCIES = ['weekly', 'biweekly', 'monthly'];
const MAX_INSTALLMENTS = 36;

const err = (status, message) => Object.assign(new Error(message), { status });
const today = () => accounting.today();
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const addDays = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const addMonths = (d, n) => {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
};
const usd = (c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c / 100);

// ------------------------------------------------------------------ access
function staffPropertyIds(ax) {
  if (!ax) return [];
  if (ax.isAdmin) return db.prepare('SELECT id FROM properties').all().map((r) => r.id);
  if (!ax.staff || !['view', 'edit'].includes(ax.level('accounting'))) return [];
  return db.prepare('SELECT property_id FROM property_staff WHERE user_id = ?').all(ax.userId).map((r) => r.property_id);
}
const canView = (ax, pid) => staffPropertyIds(ax).includes(pid);
const canManage = (ax, pid) => R.manages(ax, pid, 'accounting');
const canUseRegister = (ax) => staffPropertyIds(ax).length > 0;

// ------------------------------------------------------------------ leases
function leaseInfo(leaseId) {
  const l = db.prepare(`SELECT l.id, l.status, l.start_date, l.end_date, l.rent_cents, u.id AS unit_id, u.unit_number, p.id AS property_id, p.name AS property_name
    FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(leaseId);
  if (!l) return null;
  const people = db.prepare(`SELECT r.id, r.first_name, r.last_name, r.email, r.phone, r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
    WHERE lr.lease_id = ? ORDER BY r.last_name, r.first_name`).all(leaseId);
  return { ...l, people, tenants: people.map((p) => `${p.first_name || ''} ${p.last_name || ''}`.trim()).filter(Boolean).join(', ') };
}
const residentUserIds = (leaseId) => db.prepare(`SELECT DISTINCT r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? AND r.user_id IS NOT NULL`).all(leaseId).map((r) => r.user_id);
const staffUserIds = (pid) => db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(pid).map((r) => r.user_id);

/** Open charges on a lease with what is left on each, oldest first. */
const openCharges = (leaseId) => accounting.openCharges(leaseId).filter((c) => c.remaining_cents > 0);
/** Past due: what is left on charges due before `on`. */
function pastDue(leaseId, on = today()) {
  const rows = openCharges(leaseId).filter((c) => c.due_date < on);
  const oldest = rows.length ? rows[0].due_date : null;
  return { cents: rows.reduce((s, c) => s + c.remaining_cents, 0), oldest, days: oldest ? Math.floor((Date.parse(on) - Date.parse(oldest)) / 86400000) : 0, charges: rows };
}

// ------------------------------------------------------------------ cases
const getCase = (id) => db.prepare('SELECT * FROM collection_cases WHERE id = ?').get(id);
const openCaseFor = (leaseId) => db.prepare("SELECT * FROM collection_cases WHERE lease_id = ? AND status = 'open'").get(leaseId);
const event = (caseId, kind, { body = null, amount_cents = null, ref_id = null, userId = null } = {}) =>
  db.prepare('INSERT INTO collection_events (case_id, kind, body, amount_cents, ref_id, user_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING id').get(caseId, kind, body, amount_cents, ref_id, userId).id;
const touch = (id, sets = {}) => {
  const cols = Object.keys(sets);
  db.prepare(`UPDATE collection_cases SET ${cols.map((c) => `${c} = ?, `).join('')}updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => sets[c]), id);
};

function requireManage(ax, c) {
  if (!c) throw err(404, 'Not found.');
  if (!canManage(ax, c.property_id)) throw err(403, 'Only staff with accounting edit access to this property can change collections.');
}

/** Opens a case for a lease (or returns its open case). */
function open(ax, leaseId, { note = '' } = {}) {
  const l = leaseInfo(leaseId);
  if (!l) throw err(404, 'Lease not found.');
  if (!canManage(ax, l.property_id)) throw err(403, 'Only staff with accounting edit access to this property can open a collection case.');
  const existing = openCaseFor(leaseId);
  if (existing) return existing.id;
  const balance = accounting.leaseBalance(leaseId);
  if (balance <= 0) throw err(400, 'This lease has no balance to collect.');
  return accounting.tx(() => {
    const { id } = db.prepare(`INSERT INTO collection_cases (lease_id, property_id, balance_at_open_cents, assigned_to, opened_by, next_action_on, next_action)
      VALUES (?, ?, ?, ?, ?, ?, 'Contact the tenant') RETURNING id`).get(leaseId, l.property_id, balance, ax.userId, ax.userId, today());
    event(id, 'opened', { body: str(note, 2000) || null, amount_cents: balance, userId: ax.userId });
    return id;
  });
}

/** Logs a contact or note; a promise to pay records the amount and date. */
function log(ax, caseId, { kind = 'note', body = '', promise_amount = '', promise_on = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to add to it.');
  if (kind === 'promise') {
    const cents = R.dollarsToCents(promise_amount);
    if (!Number.isSafeInteger(cents) || cents <= 0) throw err(400, 'Promise: enter the amount the tenant promised.');
    if (!isDate(promise_on) || promise_on < today()) throw err(400, 'Promise: enter the date they will pay (today or later).');
    return accounting.tx(() => {
      touch(caseId, { promise_cents: cents, promise_on, stage: ['new', 'contacted'].includes(c.stage) ? 'promise' : c.stage, next_action_on: addDays(promise_on, 1), next_action: 'Check the promised payment arrived' });
      return event(caseId, 'promise', { body: str(body, 2000) || null, amount_cents: cents, userId: ax.userId, ref_id: null });
    });
  }
  if (!CONTACT_KINDS.includes(kind)) throw err(400, 'Choose note, call, email, text or visit.');
  const text = str(body, 4000);
  if (!text) throw err(400, 'Write what happened.');
  return accounting.tx(() => {
    if (kind !== 'note' && c.stage === 'new') touch(caseId, { stage: 'contacted' });
    else touch(caseId);
    return event(caseId, kind, { body: text, userId: ax.userId });
  });
}

/** Stage, next action date and text, and who works the case. */
function update(ax, caseId, { stage, next_action_on, next_action, assigned_to } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to change it.');
  const sets = {};
  if (stage !== undefined && stage !== c.stage) {
    if (!STAGES.includes(stage)) throw err(400, 'Choose a stage.');
    if (stage === 'plan' && !activePlan(c.lease_id)) throw err(400, 'Set up a payment plan to move the case to that stage.');
    sets.stage = stage;
  }
  if (next_action_on !== undefined) {
    if (next_action_on && !isDate(next_action_on)) throw err(400, 'Next action: enter a date.');
    sets.next_action_on = next_action_on || null;
  }
  if (next_action !== undefined) sets.next_action = str(next_action, 200) || null;
  if (assigned_to !== undefined) {
    const uid = assigned_to ? Number(assigned_to) : null;
    if (uid && !assignees(c.property_id).some((u) => u.id === uid)) throw err(400, 'Assign the case to staff of this property.');
    sets.assigned_to = uid;
  }
  if (!Object.keys(sets).length) return;
  accounting.tx(() => {
    touch(caseId, sets);
    if (sets.stage) event(caseId, 'stage', { body: `${STAGE_LABEL[c.stage]} → ${STAGE_LABEL[sets.stage]}`, userId: ax.userId });
  });
}

/** People who can be assigned: admins and the property's staff with accounting edit. */
function assignees(pid) {
  const ids = new Set([...staffUserIds(pid), ...db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id)]);
  return [...ids].map((uid) => db.prepare('SELECT * FROM users WHERE id = ?').get(uid)).filter(Boolean)
    .filter((u) => canManage(R.accessFor(u), pid))
    .map((u) => ({ id: u.id, name: u.display_name || u.email }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function close(ax, caseId, { outcome, body = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') return;
  if (!OUTCOMES.includes(outcome)) throw err(400, 'Choose how the case ended.');
  if (outcome === 'paid' && accounting.leaseBalance(c.lease_id) > 0) throw err(400, 'The lease still has a balance. Choose another outcome, or write off the rest first.');
  const plan = activePlan(c.lease_id);
  accounting.tx(() => {
    if (plan && plan.case_id === caseId) endPlan(plan.id, 'cancelled', ax.userId, 'Case closed');
    touch(caseId, { status: 'closed', outcome, closed_at: new Date().toISOString().slice(0, 19).replace('T', ' '), next_action_on: null, next_action: null });
    event(caseId, 'closed', { body: [OUTCOME_LABEL[outcome], str(body, 1000)].filter(Boolean).join(' · '), userId: ax.userId });
  });
}

function reopen(ax, caseId) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status === 'open') return;
  if (openCaseFor(c.lease_id)) throw err(400, 'This lease already has an open case.');
  accounting.tx(() => {
    touch(caseId, { status: 'open', outcome: null, closed_at: null, next_action_on: today(), next_action: 'Review the case' });
    event(caseId, 'reopened', { userId: ax.userId });
  });
}

// ------------------------------------------------------------------ write-offs
/** Writes off part or all of the lease balance to Bad debt. */
function writeOff(ax, caseId, { amount, reason = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  const cents = R.dollarsToCents(amount);
  const bal = accounting.leaseBalance(c.lease_id);
  if (!Number.isSafeInteger(cents) || cents <= 0) throw err(400, 'Write-off: enter an amount.');
  if (cents > bal) throw err(400, `Write-off: the lease balance is ${usd(bal)}; you cannot write off more.`);
  const why = str(reason, 300);
  if (!why) throw err(400, 'Write-off: give a reason (for example, tenant moved out and cannot be found).');
  return accounting.tx(() => {
    const creditId = accounting.createCredit({ lease_id: c.lease_id, amount_cents: cents, account_key: 'bad_debt', description: `Written off: ${why}`, source_type: 'collection', source_id: caseId }, ax.userId);
    event(caseId, 'write_off', { body: why, amount_cents: cents, ref_id: creditId, userId: ax.userId });
    return creditId;
  });
}

function voidWriteOff(ax, caseId, creditId) {
  const c = getCase(caseId);
  requireManage(ax, c);
  const credit = db.prepare("SELECT * FROM lease_credits WHERE id = ? AND source_type = 'collection' AND source_id = ?").get(creditId, caseId);
  if (!credit) throw err(404, 'Write-off not found.');
  if (credit.status === 'void') return;
  accounting.tx(() => {
    accounting.voidCredit(creditId, ax.userId);
    event(caseId, 'write_off_void', { amount_cents: credit.amount_cents, ref_id: creditId, userId: ax.userId });
  });
}
const writeOffs = (caseId) => db.prepare("SELECT * FROM lease_credits WHERE source_type = 'collection' AND source_id = ? ORDER BY id").all(caseId);

// ------------------------------------------------------------------ payment plans
const activePlan = (leaseId) => db.prepare("SELECT * FROM payment_plans WHERE lease_id = ? AND status = 'active'").get(leaseId);
const getPlan = (id) => db.prepare('SELECT * FROM payment_plans WHERE id = ?').get(id);

/** The installment schedule for an amount: an optional down payment, then equal parts (the last one takes the rounding). */
function schedule({ total_cents, count, frequency, first_due, down_cents = 0 }) {
  if (!Number.isSafeInteger(total_cents) || total_cents <= 0) throw err(400, 'Nothing to put on a plan.');
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > MAX_INSTALLMENTS) throw err(400, `Installments: choose 1 to ${MAX_INSTALLMENTS}.`);
  if (!FREQUENCIES.includes(frequency)) throw err(400, 'Choose weekly, every two weeks or monthly.');
  if (!isDate(first_due)) throw err(400, 'First payment: enter a date.');
  if (!Number.isSafeInteger(down_cents) || down_cents < 0 || down_cents >= total_cents) throw err(400, 'Down payment: must be less than the amount on the plan.');
  const out = [];
  let d = first_due;
  if (down_cents > 0) { out.push({ due_date: d, amount_cents: down_cents, down: true }); d = step(d, frequency, 1); }
  const rest = total_cents - down_cents;
  const each = Math.floor(rest / n);
  for (let i = 0; i < n; i++) out.push({ due_date: step(first_due, frequency, i + (down_cents > 0 ? 1 : 0)), amount_cents: i === n - 1 ? rest - each * (n - 1) : each });
  if (out.some((x) => x.amount_cents <= 0)) throw err(400, 'Installments: too many for this amount.');
  return out;
}
const step = (d, frequency, i) => (frequency === 'monthly' ? addMonths(d, i) : addDays(d, i * (frequency === 'weekly' ? 7 : 14)));

/**
 * Sets up a plan for everything past due on the case's lease (or, with
 * includeCurrent, every open charge). One active plan per lease.
 */
function createPlan(ax, caseId, { count, frequency = 'monthly', first_due, down_payment = '', grace_days = 5, terms = '', include_current = false } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to set up a plan.');
  if (activePlan(c.lease_id)) throw err(400, 'This lease already has an active payment plan. Cancel it first.');
  if (isDate(first_due) && first_due < today()) throw err(400, 'First payment: choose today or a later date.');
  const charges = include_current ? openCharges(c.lease_id) : pastDue(c.lease_id).charges;
  const total = charges.reduce((s, ch) => s + ch.remaining_cents, 0);
  if (total <= 0) throw err(400, include_current ? 'This lease has no open charges.' : 'Nothing is past due. Include charges not yet due to plan them.');
  const down = down_payment === '' || down_payment === undefined ? 0 : R.dollarsToCents(down_payment);
  const sched = schedule({ total_cents: total, count, frequency, first_due, down_cents: down });
  const grace = Number.isInteger(Number(grace_days)) ? Math.min(30, Math.max(0, Number(grace_days))) : 5;
  const planId = accounting.tx(() => {
    const { id } = db.prepare(`INSERT INTO payment_plans (lease_id, case_id, total_cents, frequency, start_date, grace_days, terms, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(c.lease_id, caseId, total, frequency, today(), grace, str(terms, 2000) || null, ax.userId);
    const insC = db.prepare('INSERT INTO payment_plan_charges (plan_id, charge_id, covered_cents) VALUES (?, ?, ?)');
    for (const ch of charges) insC.run(id, ch.id, ch.remaining_cents);
    const insI = db.prepare('INSERT INTO payment_plan_installments (plan_id, seq, due_date, amount_cents) VALUES (?, ?, ?, ?)');
    sched.forEach((s, i) => insI.run(id, i + 1, s.due_date, s.amount_cents));
    touch(caseId, { stage: 'plan', next_action_on: addDays(sched[0].due_date, grace + 1), next_action: 'Check the first plan payment arrived', promise_cents: null, promise_on: null });
    event(caseId, 'plan', { body: `${sched.length} payment${sched.length === 1 ? '' : 's'}, ${frequency === 'biweekly' ? 'every two weeks' : frequency}, first due ${sched[0].due_date}`, amount_cents: total, ref_id: id, userId: ax.userId });
    return id;
  });
  for (const uid of residentUserIds(c.lease_id)) {
    notify.notify(uid, { kind: 'payment_plan', title: `Payment plan set up: ${usd(total)}`, body: `${sched.length} payment${sched.length === 1 ? '' : 's'}, the first of ${usd(sched[0].amount_cents)} due ${sched[0].due_date}.`, link: '/app/portal#payment-plan', dedupeKey: `payment-plan-${planId}`, email: true });
  }
  return planId;
}

/**
 * Where a plan stands: paid off the covered charges so far, what is left,
 * and each installment's status against the running total due.
 */
function planStatus(plan, on = today()) {
  const covered = db.prepare(`SELECT pc.charge_id, pc.covered_cents, c.status, c.amount_cents,
      c.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0) AS remaining
    FROM payment_plan_charges pc JOIN charges c ON c.id = pc.charge_id WHERE pc.plan_id = ?`).all(plan.id);
  // A voided charge no longer needs paying: it counts as settled.
  const left = covered.reduce((s, r) => s + (r.status === 'void' ? 0 : Math.min(r.covered_cents, Math.max(0, r.remaining))), 0);
  const paid = plan.total_cents - left;
  const inst = db.prepare('SELECT * FROM payment_plan_installments WHERE plan_id = ? ORDER BY seq').all(plan.id);
  let cum = 0; let missed = 0; let next = null;
  const rows = inst.map((i) => {
    const before = cum; cum += i.amount_cents;
    let status;
    if (paid >= cum) status = 'paid';
    else if (plan.status !== 'active') status = 'unpaid';
    else if (addDays(i.due_date, plan.grace_days) < on) { status = 'missed'; missed += 1; }
    else status = paid > before ? 'partial' : 'due';
    if (!next && ['due', 'partial', 'missed'].includes(status)) next = { ...i, owed_cents: cum - Math.max(paid, before) };
    return { ...i, status, paid_cents: Math.max(0, Math.min(i.amount_cents, paid - before)) };
  });
  const dueByNow = inst.filter((i) => i.due_date <= on).reduce((s, i) => s + i.amount_cents, 0);
  return { plan, paid_cents: paid, left_cents: left, installments: rows, missed, next, behind_cents: Math.max(0, dueByNow - paid), on_track: missed === 0, done: left === 0 };
}

function endPlan(planId, status, userId, body = null) {
  const p = getPlan(planId);
  if (!p || p.status !== 'active') return;
  db.prepare("UPDATE payment_plans SET status = ?, ended_at = datetime('now') WHERE id = ?").run(status, planId);
  if (p.case_id) {
    event(p.case_id, status === 'completed' ? 'plan_completed' : status === 'defaulted' ? 'plan_defaulted' : 'plan_cancelled', { body, ref_id: planId, userId });
  }
}

/** Staff end a plan: cancelled (agreed to stop) or defaulted (tenant stopped paying). */
function stopPlan(ax, planId, { status, reason = '' } = {}) {
  const p = getPlan(planId);
  if (!p) throw err(404, 'Plan not found.');
  const c = p.case_id ? getCase(p.case_id) : null;
  if (!canManage(ax, (c || leaseInfo(p.lease_id)).property_id)) throw err(403, 'Only staff with accounting edit access to this property can change the plan.');
  if (!['cancelled', 'defaulted'].includes(status)) throw err(400, 'Choose cancel or default.');
  accounting.tx(() => {
    endPlan(planId, status, ax.userId, str(reason, 500) || null);
    if (c && c.status === 'open' && c.stage === 'plan') touch(c.id, { stage: 'contacted', next_action_on: today(), next_action: status === 'defaulted' ? 'Decide the next step after the missed plan' : 'Agree on the next step' });
  });
}

const plansFor = (leaseId) => db.prepare('SELECT * FROM payment_plans WHERE lease_id = ? ORDER BY id DESC').all(leaseId).map((p) => planStatus(p));
/** True when a charge is covered by an active plan (late fees are not added to it). */
const chargeOnActivePlan = (chargeId) => Boolean(db.prepare(`SELECT 1 FROM payment_plan_charges pc JOIN payment_plans p ON p.id = pc.plan_id
  WHERE pc.charge_id = ? AND p.status = 'active'`).get(chargeId));

// ------------------------------------------------------------------ register
/**
 * Leases with a past-due balance or an open case, for the person's
 * properties. filter: stage (any stage, 'none' = no case yet, 'behind' = plan
 * behind, 'closed'), property_id, q (tenant, unit, property), min_days.
 */
function register(ax, { stage = '', property_id = null, q = '', min_days = 0, on = today() } = {}) {
  const ids = staffPropertyIds(ax);
  const props = ids.length ? db.prepare(`SELECT id, name FROM properties WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`).all(...ids) : [];
  const pick = ids.includes(Number(property_id)) ? [Number(property_id)] : ids;
  if (!pick.length) return { rows: [], props, totals: { past_due_cents: 0, leases: 0, open_cases: 0, plans: 0, behind: 0 } };
  const ph = pick.map(() => '?').join(',');
  const leaseIds = new Set([
    ...accounting.arAging({ propertyIds: pick, on }).filter((a) => a.total - a.current > 0).map((a) => a.lease_id),
    ...db.prepare(`SELECT lease_id FROM collection_cases WHERE property_id IN (${ph}) AND status = 'open'`).all(...pick).map((r) => r.lease_id),
    ...(stage === 'closed' ? db.prepare(`SELECT lease_id FROM collection_cases WHERE property_id IN (${ph}) AND status = 'closed'`).all(...pick).map((r) => r.lease_id) : []),
  ]);
  const term = str(q, 80).toLowerCase();
  let rows = [...leaseIds].map((lid) => {
    const l = leaseInfo(lid);
    const pd = pastDue(lid, on);
    const kase = stage === 'closed'
      ? db.prepare("SELECT * FROM collection_cases WHERE lease_id = ? AND status = 'closed' ORDER BY id DESC").get(lid)
      : openCaseFor(lid);
    const plan = activePlan(lid);
    const ps = plan ? planStatus(plan, on) : null;
    return { lease: l, balance_cents: accounting.leaseBalance(lid), past_due_cents: pd.cents, oldest_due: pd.oldest, days_late: pd.days, kase, plan: ps };
  });
  rows = rows.filter((r) => {
    if (stage === 'none' && r.kase) return false;
    if (stage === 'behind' && !(r.plan && r.plan.missed)) return false;
    if (stage === 'closed' && !r.kase) return false;
    if (STAGES.includes(stage) && (!r.kase || r.kase.stage !== stage)) return false;
    if (min_days && r.days_late < Number(min_days)) return false;
    if (term && !`${r.lease.tenants} ${r.lease.unit_number} ${r.lease.property_name}`.toLowerCase().includes(term)) return false;
    return true;
  }).sort((a, b) => b.past_due_cents - a.past_due_cents || b.days_late - a.days_late);
  const open = rows.filter((r) => r.kase && r.kase.status === 'open');
  return {
    rows, props,
    totals: { past_due_cents: rows.reduce((s, r) => s + r.past_due_cents, 0), leases: rows.length, open_cases: open.length, plans: rows.filter((r) => r.plan).length, behind: rows.filter((r) => r.plan && r.plan.missed).length },
  };
}

/** Everything the case page shows. */
function detail(caseId) {
  const c = getCase(caseId);
  if (!c) return null;
  const lease = leaseInfo(c.lease_id);
  const events = db.prepare(`SELECT e.*, u.display_name AS user_name FROM collection_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.case_id = ? ORDER BY e.id DESC`).all(caseId);
  const assignee = c.assigned_to ? db.prepare('SELECT id, display_name AS name, email FROM users WHERE id = ?').get(c.assigned_to) : null;
  const aging = accounting.arAging({ propertyIds: [c.property_id] }).find((a) => a.lease_id === c.lease_id) || null;
  const others = db.prepare('SELECT id, status, outcome, created_at, closed_at FROM collection_cases WHERE lease_id = ? AND id != ? ORDER BY id DESC').all(c.lease_id, caseId);
  return { kase: c, lease, events, assignee, aging, balance_cents: accounting.leaseBalance(c.lease_id), pastDue: pastDue(c.lease_id), plans: plansFor(c.lease_id), writeOffs: writeOffs(caseId), others, assignees: assignees(c.property_id) };
}

/** Cases with a past-due next action or a plan behind, for the dashboard's needs-attention list. */
function attentionCount(propertyIds, on = today()) {
  if (!propertyIds.length) return 0;
  const ph = propertyIds.map(() => '?').join(',');
  const due = db.prepare(`SELECT COUNT(*) AS n FROM collection_cases WHERE status = 'open' AND property_id IN (${ph}) AND next_action_on IS NOT NULL AND next_action_on < ?`).get(...propertyIds, on).n;
  const behind = db.prepare(`SELECT p.* FROM payment_plans p JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id
    WHERE p.status = 'active' AND u.property_id IN (${ph})`).all(...propertyIds).filter((p) => planStatus(p, on).missed).length;
  return due + behind;
}

/** A resident's plans (portal), newest first. */
function forResident(userId) {
  const leaseIds = db.prepare(`SELECT DISTINCT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?`).all(userId).map((r) => r.lease_id);
  return leaseIds.flatMap((lid) => db.prepare("SELECT * FROM payment_plans WHERE lease_id = ? AND status IN ('active', 'completed') ORDER BY id DESC").all(lid)
    .map((p) => ({ ...planStatus(p), lease: leaseInfo(lid) })));
}

/**
 * Daily: completes plans that are paid off, records newly missed
 * installments (the team and the residents hear), and reminds residents three
 * days before an installment is due.
 */
function daily({ on = today() } = {}) {
  const out = { completed: 0, missed: 0, reminders: 0 };
  for (const p of db.prepare("SELECT * FROM payment_plans WHERE status = 'active'").all()) {
    const st = planStatus(p, on);
    const l = leaseInfo(p.lease_id);
    if (st.done) {
      accounting.tx(() => {
        endPlan(p.id, 'completed', null, 'Every installment paid');
        if (p.case_id) {
          const c = getCase(p.case_id);
          if (c && c.status === 'open' && accounting.leaseBalance(p.lease_id) <= 0) {
            touch(c.id, { status: 'closed', outcome: 'plan_completed', closed_at: new Date().toISOString().slice(0, 19).replace('T', ' '), next_action_on: null, next_action: null });
            event(c.id, 'closed', { body: OUTCOME_LABEL.plan_completed });
          }
        }
      });
      for (const uid of residentUserIds(p.lease_id)) notify.notify(uid, { kind: 'payment_plan', title: 'Payment plan complete', body: `Thank you: the ${usd(p.total_cents)} plan is paid off.`, link: '/app/portal#payment-plan', dedupeKey: `payment-plan-done-${p.id}` });
      out.completed += 1;
      continue;
    }
    for (const i of st.installments) {
      if (i.status === 'missed' && !i.missed_at) {
        accounting.tx(() => {
          db.prepare("UPDATE payment_plan_installments SET missed_at = datetime('now') WHERE id = ?").run(i.id);
          if (p.case_id) {
            event(p.case_id, 'missed_installment', { body: `Payment ${i.seq} of ${usd(i.amount_cents)} due ${i.due_date} was not paid in full.`, amount_cents: i.amount_cents - i.paid_cents, ref_id: i.id });
            touch(p.case_id, { next_action_on: on, next_action: 'Follow up on the missed plan payment' });
          }
        });
        for (const uid of staffUserIds(l.property_id)) notify.notify(uid, { kind: 'payment_plan_missed', title: `Missed plan payment: ${l.property_name} unit ${l.unit_number}`, body: `${l.tenants || 'Tenant'}: ${usd(i.amount_cents - i.paid_cents)} of payment ${i.seq} (due ${i.due_date}) is unpaid.`, link: p.case_id ? `/app/collections/${p.case_id}` : `/app/leases/${p.lease_id}`, dedupeKey: `plan-missed-${i.id}` });
        for (const uid of residentUserIds(p.lease_id)) notify.notify(uid, { kind: 'payment_plan_missed', title: 'A payment plan payment is overdue', body: `${usd(i.amount_cents - i.paid_cents)} was due ${i.due_date}. Please pay or contact the office.`, link: '/app/portal#payment-plan', dedupeKey: `plan-missed-res-${i.id}`, email: true });
        out.missed += 1;
      }
    }
    const soon = st.installments.find((i) => ['due', 'partial'].includes(i.status) && i.due_date === addDays(on, 3));
    if (soon) {
      for (const uid of residentUserIds(p.lease_id)) notify.notify(uid, { kind: 'payment_plan', title: `Plan payment due ${soon.due_date}`, body: `${usd(soon.amount_cents - soon.paid_cents)} is due in 3 days.`, link: '/app/portal#payment-plan', dedupeKey: `plan-remind-${soon.id}` });
      out.reminders += 1;
    }
  }
  return out;
}

module.exports = {
  STAGES, STAGE_LABEL, OUTCOMES, OUTCOME_LABEL, CONTACT_KINDS, FREQUENCIES, MAX_INSTALLMENTS,
  staffPropertyIds, canView, canManage, canUseRegister, leaseInfo, pastDue,
  open, log, update, close, reopen, getCase, openCaseFor, writeOff, voidWriteOff, writeOffs,
  schedule, createPlan, planStatus, stopPlan, activePlan, plansFor, chargeOnActivePlan,
  register, detail, attentionCount, forResident, daily, today,
};
