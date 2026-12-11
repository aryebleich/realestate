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
  return { kase: c, lease, letters: lettersFor(caseId), pending: pendingRequest(c.lease_id), events, assignee, aging, balance_cents: accounting.leaseBalance(c.lease_id), pastDue: pastDue(c.lease_id), plans: plansFor(c.lease_id), writeOffs: writeOffs(caseId), others, assignees: assignees(c.property_id) };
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

// ------------------------------------------------------------------ letters
const LETTERS = {
  reminder: { name: 'Friendly reminder', short: 'Reminder', days: 7 },
  demand: { name: 'Demand for payment', short: 'Demand', days: 10 },
  final: { name: 'Final notice', short: 'Final notice', days: 10 },
};
// Shown to staff on every letter; the tenant never sees it.
const ATTORNEY_NOTE = 'This letter is a template. What a demand letter must say, how much time the tenant must be given, what you may threaten, and how a notice must be delivered depend on federal and state debt collection law and your lease.';
const longDate = (d) => new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));

/** The letter text for a case: greeting, the itemized past-due charges, what to do by when. */
function letterText(caseId, kind, payBy) {
  const c = getCase(caseId);
  const l = leaseInfo(c.lease_id);
  const pd = pastDue(c.lease_id);
  const plan = activePlan(c.lease_id);
  const items = pd.charges.map((ch) => `  ${ch.due_date}  ${accounting.chargeLabel(ch.kind)}${ch.description ? ` (${ch.description})` : ''}: ${usd(ch.remaining_cents)}`).join('\n');
  const who = l.tenants || 'Resident';
  const where = `${l.property_name}, unit ${l.unit_number}`;
  const lines = [`Dear ${who},`, ''];
  if (kind === 'reminder') {
    lines.push(`This is a friendly reminder that your account for ${where} shows ${usd(pd.cents)} past due:`, '', items, '',
      `Please pay by ${longDate(payBy)}. If you have already paid, thank you, and please disregard this letter. If you are having trouble paying, contact us: we may be able to set up a payment plan.`);
  } else if (kind === 'demand') {
    lines.push(`Our records show that ${usd(pd.cents)} is past due on your lease for ${where}:`, '', items, '',
      `Please pay the full amount by ${longDate(payBy)}, or contact us before that date to agree on a payment plan.`,
      '', 'If you believe this amount is wrong, tell us in writing before that date and we will review your account and send you a copy of your ledger.');
  } else {
    lines.push(`This is our final notice about ${usd(pd.cents)} past due on your lease for ${where}:`, '', items, '',
      `Unless the full amount is paid, or we have agreed on a payment plan, by ${longDate(payBy)}, we may refer the balance to a collection agency or take other steps the law allows.`,
      '', 'If you believe this amount is wrong, tell us in writing before that date and we will review your account.');
  }
  if (plan) lines.push('', 'You have an active payment plan. Payments made on the plan count toward this amount.');
  lines.push('', 'You can see your account and pay in your resident portal.', '', 'Sincerely,', `The management of ${l.property_name}`);
  return { text: lines.join('\n'), amount_cents: pd.cents };
}

/** Saves and sends a letter (in the app and by email) to the residents on the lease. */
function sendLetter(ax, caseId, { kind, pay_by } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to send a letter.');
  if (!LETTERS[kind]) throw err(400, 'Choose which letter to send.');
  const payBy = pay_by || addDays(today(), LETTERS[kind].days);
  if (!isDate(payBy) || payBy <= today()) throw err(400, 'Pay by: choose a date after today.');
  const { text, amount_cents } = letterText(caseId, kind, payBy);
  if (amount_cents <= 0) throw err(400, 'Nothing is past due, so there is nothing to ask for.');
  const recipients = residentUserIds(c.lease_id);
  const lid = accounting.tx(() => {
    const { id } = db.prepare('INSERT INTO collection_letters (case_id, kind, pay_by, amount_cents, body, sent_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .get(caseId, kind, payBy, amount_cents, text, ax.userId);
    const sets = { next_action_on: addDays(payBy, 1), next_action: `Check for payment after the ${LETTERS[kind].short.toLowerCase()}` };
    if (kind !== 'reminder' && ['new', 'contacted', 'promise'].includes(c.stage)) sets.stage = 'notice';
    touch(caseId, sets);
    event(caseId, 'letter', { body: `${LETTERS[kind].name}, pay by ${payBy}${recipients.length ? '' : ' (no resident has an account: print and mail it)'}`, amount_cents, ref_id: id, userId: ax.userId });
    if (sets.stage) event(caseId, 'stage', { body: `${STAGE_LABEL[c.stage]} → ${STAGE_LABEL.notice}`, userId: ax.userId });
    return id;
  });
  for (const uid of recipients) {
    notify.notify(uid, { kind: 'collection_letter', title: `${LETTERS[kind].name}: ${usd(amount_cents)} past due`, body: `Please pay by ${longDate(payBy)} or contact the office.`, link: `/app/collections/letters/${lid}`, dedupeKey: `collection-letter-${lid}`, email: true });
  }
  return lid;
}
const getLetter = (id) => db.prepare('SELECT * FROM collection_letters WHERE id = ?').get(id);
/** Who and where, for the top of a letter. */
function letterHead(caseId) {
  const c = getCase(caseId);
  const l = leaseInfo(c.lease_id);
  const p = db.prepare('SELECT address_line1, city, state, postal_code FROM properties WHERE id = ?').get(l.property_id) || {};
  return { ...l, address: [p.address_line1, p.city, [p.state, p.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ') };
}
/** Letters sent about the signed-in tenant's leases, newest first. */
const lettersForResident = (userId) => db.prepare(`SELECT cl.*, c.lease_id FROM collection_letters cl JOIN collection_cases c ON c.id = cl.case_id
  WHERE c.lease_id IN (SELECT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?) ORDER BY cl.id DESC LIMIT 10`).all(userId);
const lettersFor = (caseId) => db.prepare('SELECT * FROM collection_letters WHERE case_id = ? ORDER BY id DESC').all(caseId);
/** Staff of the property, or a resident on the lease, may read a letter. */
function canReadLetter(ax, letter) {
  const c = getCase(letter.case_id);
  if (!c) return false;
  if (canView(ax, c.property_id)) return true;
  return residentUserIds(c.lease_id).includes(ax.userId);
}

// ------------------------------------------------------------------ agency
/** Places the balance with a collection agency (recorded here; the agency works it outside the app). */
function referToAgency(ax, caseId, { agency_name, agency_ref = '', fee_pct = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to refer it.');
  const name = str(agency_name, 120);
  if (!name) throw err(400, 'Agency: enter the agency name.');
  const pct = fee_pct === '' || fee_pct === undefined ? null : Number(fee_pct);
  if (pct !== null && !(pct >= 0 && pct <= 60)) throw err(400, 'Agency fee: enter a percentage from 0 to 60.');
  const bal = accounting.leaseBalance(c.lease_id);
  if (bal <= 0) throw err(400, 'There is no balance to refer.');
  if (activePlan(c.lease_id)) throw err(400, 'End the active payment plan before referring the balance to an agency.');
  accounting.tx(() => {
    touch(caseId, { stage: 'agency', agency_name: name, agency_ref: str(agency_ref, 80) || null, agency_placed_on: today(), agency_placed_cents: bal, agency_fee_pct: pct, next_action_on: addDays(today(), 30), next_action: 'Ask the agency for an update' });
    event(caseId, 'agency', { body: `${name}${agency_ref ? ` (ref ${str(agency_ref, 80)})` : ''}${pct !== null ? `, fee ${pct}%` : ''}`, amount_cents: bal, userId: ax.userId });
  });
}
function recallFromAgency(ax, caseId, { reason = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (!c.agency_name) throw err(400, 'This case is not with an agency.');
  accounting.tx(() => {
    touch(caseId, { stage: 'contacted', agency_name: null, agency_ref: null, agency_placed_on: null, agency_placed_cents: null, agency_fee_pct: null, next_action_on: today(), next_action: 'Decide the next step' });
    event(caseId, 'agency_recalled', { body: `${c.agency_name}${reason ? `: ${str(reason, 300)}` : ''}`, userId: ax.userId });
  });
}

/** What an agency needs: the tenant, last known contact details, the lease, the balance and the ledger (CSV). */
function agencyCsv(caseId) {
  const c = getCase(caseId);
  const l = leaseInfo(c.lease_id);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Section', 'Field', 'Value']];
  rows.push(['Account', 'Case', `#${c.id}`], ['Account', 'Property', l.property_name], ['Account', 'Unit', l.unit_number],
    ['Account', 'Lease', `${l.start_date} to ${l.end_date || ''} (${l.status})`], ['Account', 'Balance', (accounting.leaseBalance(c.lease_id) / 100).toFixed(2)],
    ['Account', 'Placed with', c.agency_name || ''], ['Account', 'Agency reference', c.agency_ref || ''], ['Account', 'Placed on', c.agency_placed_on || '']);
  for (const p of l.people) rows.push(['Tenant', 'Name', `${p.first_name || ''} ${p.last_name || ''}`.trim()], ['Tenant', 'Email', p.email || ''], ['Tenant', 'Phone', p.phone || '']);
  rows.push([], ['Ledger', 'Date', 'Item', 'Amount', 'Balance']);
  for (const e of accounting.leaseLedger(c.lease_id).filter((x) => x.counts)) {
    rows.push(['Ledger', e.date, `${e.label}${e.description ? ` · ${e.description}` : ''}`, ((e.type === 'charge' ? 1 : -1) * e.amount_cents / 100).toFixed(2), (e.balance_cents / 100).toFixed(2)]);
  }
  return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

// ------------------------------------------------------------------ settlements
/**
 * Settles the case: the tenant paid what was agreed, and the rest of the
 * balance is forgiven (written off to Bad debt). Closes the case as settled.
 */
function settle(ax, caseId, { agreed = '', note = '' } = {}) {
  const c = getCase(caseId);
  requireManage(ax, c);
  if (c.status !== 'open') throw err(400, 'Reopen the case to settle it.');
  const bal = accounting.leaseBalance(c.lease_id);
  if (bal <= 0) throw err(400, 'There is nothing left to forgive: close the case as paid.');
  const agreedCents = agreed === '' ? null : R.dollarsToCents(agreed);
  if (agreedCents !== null && (!Number.isSafeInteger(agreedCents) || agreedCents < 0)) throw err(400, 'Settlement: enter the amount agreed.');
  const plan = activePlan(c.lease_id);
  return accounting.tx(() => {
    if (plan) endPlan(plan.id, 'cancelled', ax.userId, 'Settled');
    const creditId = accounting.createCredit({ lease_id: c.lease_id, amount_cents: bal, account_key: 'bad_debt', description: `Settlement: rest of balance forgiven${note ? ` (${str(note, 120)})` : ''}`, source_type: 'collection', source_id: caseId }, ax.userId);
    event(caseId, 'settled', { body: [agreedCents !== null ? `Agreed to accept ${usd(agreedCents)}` : null, `${usd(bal)} forgiven`, str(note, 500) || null].filter(Boolean).join(' · '), amount_cents: bal, ref_id: creditId, userId: ax.userId });
    touch(caseId, { status: 'closed', outcome: 'settled', closed_at: new Date().toISOString().slice(0, 19).replace('T', ' '), next_action_on: null, next_action: null });
    event(caseId, 'closed', { body: OUTCOME_LABEL.settled, userId: ax.userId });
    return creditId;
  });
}

// ------------------------------------------------------------------ tenant requests
/** Residents with something past due on one of their leases, and whether they may ask for a plan. */
function requestableFor(userId) {
  const leaseIds = db.prepare('SELECT DISTINCT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?').all(userId).map((r) => r.lease_id);
  return leaseIds.map((lid) => ({ lease: leaseInfo(lid), past_due_cents: pastDue(lid).cents, plan: activePlan(lid), pending: pendingRequest(lid) }))
    .filter((x) => x.past_due_cents > 0 && !x.plan);
}
const pendingRequest = (leaseId) => db.prepare(`SELECT e.* FROM collection_events e JOIN collection_cases c ON c.id = e.case_id
  WHERE c.lease_id = ? AND c.status = 'open' AND e.kind = 'plan_request' AND e.created_at >= datetime('now', '-14 days') AND NOT EXISTS (SELECT 1 FROM payment_plans p WHERE p.case_id = c.id AND p.created_at >= e.created_at)
  ORDER BY e.id DESC LIMIT 1`).get(leaseId);

/** A resident asks for a payment plan: opens a case if needed and tells the property's staff. */
function requestPlan(userId, leaseId, { payments = '', frequency = 'monthly', message = '' } = {}) {
  const ok = requestableFor(userId).find((x) => x.lease.id === Number(leaseId));
  if (!ok) throw err(400, 'There is nothing past due on this lease to put on a plan, or a plan is already active.');
  if (ok.pending) throw err(400, 'You already asked for a plan. The office will contact you.');
  const n = Number(payments);
  if (!Number.isInteger(n) || n < 1 || n > MAX_INSTALLMENTS) throw err(400, `Payments: choose 1 to ${MAX_INSTALLMENTS}.`);
  if (!FREQUENCIES.includes(frequency)) throw err(400, 'Choose weekly, every two weeks or monthly.');
  const l = ok.lease;
  const caseId = accounting.tx(() => {
    let c = openCaseFor(l.id);
    if (!c) {
      const { id } = db.prepare(`INSERT INTO collection_cases (lease_id, property_id, balance_at_open_cents, next_action_on, next_action)
        VALUES (?, ?, ?, ?, 'Answer the payment plan request') RETURNING id`).get(l.id, l.property_id, accounting.leaseBalance(l.id), today());
      event(id, 'opened', { body: 'Opened by the tenant asking for a payment plan', amount_cents: accounting.leaseBalance(l.id) });
      c = getCase(id);
    } else touch(c.id, { next_action_on: today(), next_action: 'Answer the payment plan request' });
    const freqText = frequency === 'biweekly' ? 'every two weeks' : frequency;
    event(c.id, 'plan_request', { body: `Asks for ${n} payment${n === 1 ? '' : 's'}, ${freqText}${message ? `: ${str(message, 1000)}` : ''}`, amount_cents: ok.past_due_cents, userId });
    return c.id;
  });
  for (const uid of staffUserIds(l.property_id)) {
    notify.notify(uid, { kind: 'payment_plan_request', title: `Payment plan request: ${l.property_name} unit ${l.unit_number}`, body: `${l.tenants || 'A tenant'} asks to pay ${usd(ok.past_due_cents)} in ${n} payments.`, link: `/app/collections/${caseId}#plan`, dedupeKey: `plan-request-${caseId}-${Date.now()}` });
  }
  return caseId;
}

module.exports = {
  STAGES, STAGE_LABEL, OUTCOMES, OUTCOME_LABEL, CONTACT_KINDS, FREQUENCIES, MAX_INSTALLMENTS,
  staffPropertyIds, canView, canManage, canUseRegister, leaseInfo, pastDue,
  open, log, update, close, reopen, getCase, openCaseFor, writeOff, voidWriteOff, writeOffs,
  schedule, createPlan, planStatus, stopPlan, activePlan, plansFor, chargeOnActivePlan,
  register, detail, attentionCount, forResident, daily, today,
  LETTERS, ATTORNEY_NOTE, addDays, lettersForResident, letterHead, letterText, sendLetter, getLetter, lettersFor, canReadLetter, longDate,
  referToAgency, recallFromAgency, agencyCsv, settle, requestableFor, pendingRequest, requestPlan,
};
