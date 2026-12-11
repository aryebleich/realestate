'use strict';
// Tenant debt collection: cases and their timeline, payment plans tracked
// against real payments (paid, partly paid, missed, completed), no late fees on
// plan charges, write-offs to Bad debt (the ledger must balance), roles, the
// daily job and the resident portal.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const C = require('../lib/collections');

let srv; let admin; let adm; let acct; let leasingU; let tenant; let P; let P2; let lease; let lease2;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};
const pay = (leaseId, cents, on = accounting.today()) => R.create(adm, 'payments', { lease_id: leaseId, amount_cents: cents, method: 'ach', received_on: on });

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Gail');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Maple Row', property_type: 'multifamily', address_line1: '7 Maple', city: 'Dayton', state: 'OH', late_fee_cents: 5000, late_fee_grace_days: 5 });
  P2 = R.create(adm, 'properties', { name: 'Far Away', property_type: 'multifamily', address_line1: '8 Pine', city: 'Dayton', state: 'OH' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '2B', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 120000 });
  const u2 = R.create(adm, 'units', { property_id: P2.id, unit_number: '9', status: 'occupied' });
  lease2 = R.create(adm, 'leases', { unit_id: u2.id, status: 'active', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 90000 });
  tenant = makeUser('Tess');
  const r = R.create(adm, 'residents', { first_name: 'Tess', last_name: 'Tran', email: 'tess-col@example.com', phone: '555-0100' });
  store.db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, r.id);
  R.grantRole(tenant.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  // Two months of unpaid rent.
  for (const n of [-70, -40]) accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 120000, due_date: day(n), period: day(n).slice(0, 7) });
  accounting.createCharge({ lease_id: lease2.id, kind: 'rent', amount_cents: 90000, due_date: day(-20), period: day(-20).slice(0, 7) });
  acct = makeUser('Ari');
  staff.assign(adm, acct.user.id, { role_id: roleId('accountant') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acct.user.id, P.id);
  leasingU = makeUser('Lou');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
});
test.after(() => srv.close());

test('the register lists past-due leases for the staff member\'s properties; a case opens with the balance', async () => {
  const reg = C.register(R.accessFor(acct.user));
  assert.deepEqual(reg.rows.map((r) => r.lease.id), [lease.id], 'only the property they work on');
  assert.equal(reg.rows[0].past_due_cents, 240000);
  assert.ok(reg.rows[0].days_late >= 69);
  const a = client(srv.base, acct.token);
  const page = (await a('/app/collections')).text;
  assert.match(page, /Tess Tran/);
  assert.match(page, /Open case/);
  const res = await a('/app/collections', { method: 'POST', form: { lease_id: String(lease.id) } });
  assert.equal(res.status, 303);
  const cid = Number(loc(res).match(/collections\/(\d+)/)[1]);
  const c = C.getCase(cid);
  assert.equal(c.balance_at_open_cents, 240000);
  assert.equal(c.stage, 'new');
  // Opening again returns the same open case.
  assert.equal(C.open(adm, lease.id), cid);
  assert.throws(() => C.open(adm, lease2.id + 999), /not found/);
});

test('contacts move the stage; a promise to pay is recorded; stage and next action are saved', async () => {
  const c = C.openCaseFor(lease.id);
  const a = client(srv.base, acct.token);
  let res = await a(`/app/collections/${c.id}/log`, { method: 'POST', form: { kind: 'call', body: 'Spoke with Tess; lost hours at work.' } });
  assert.match(loc(res), /saved=1/);
  assert.equal(C.getCase(c.id).stage, 'contacted');
  res = await a(`/app/collections/${c.id}/log`, { method: 'POST', form: { kind: 'promise', body: 'Will pay part Friday', promise_amount: '500', promise_on: day(3) } });
  assert.equal(C.getCase(c.id).stage, 'promise');
  assert.equal(C.getCase(c.id).promise_cents, 50000);
  res = await a(`/app/collections/${c.id}/log`, { method: 'POST', form: { kind: 'promise', promise_amount: '500', promise_on: day(-3) } });
  assert.match(loc(res), /error=Promise: enter the date/);
  res = await a(`/app/collections/${c.id}/update`, { method: 'POST', form: { stage: 'plan', next_action_on: day(1), next_action: 'x', assigned_to: String(acct.user.id) } });
  assert.match(loc(res), /Set up a payment plan/);
  res = await a(`/app/collections/${c.id}/update`, { method: 'POST', form: { stage: 'notice', next_action_on: day(2), next_action: 'Send demand letter', assigned_to: String(acct.user.id) } });
  const after = C.getCase(c.id);
  assert.equal(after.stage, 'notice');
  assert.equal(after.next_action, 'Send demand letter');
  assert.equal(after.assigned_to, acct.user.id);
  res = await a(`/app/collections/${c.id}/update`, { method: 'POST', form: { assigned_to: String(leasingU.user.id) } });
  assert.match(loc(res), /Assign the case to staff/);
  const kinds = store.db.prepare('SELECT kind FROM collection_events WHERE case_id = ? ORDER BY id').all(c.id).map((e) => e.kind);
  assert.deepEqual(kinds, ['opened', 'call', 'promise', 'stage']);
  const page = (await a(`/app/collections/${c.id}`)).text;
  assert.match(page, /Lost hours|lost hours/);
  assert.match(page, /Promise to pay/);
  assert.match(page, /\$2,400\.00/, 'amounts are shown in dollars, not cents');
});

test('roles: leasing agents and other properties cannot see or change collections', async () => {
  const c = C.openCaseFor(lease.id);
  const l = client(srv.base, leasingU.token);
  assert.equal((await l('/app/collections')).status, 404);
  assert.equal((await l(`/app/collections/${c.id}`)).status, 404);
  const res = await l(`/app/collections/${c.id}/log`, { method: 'POST', form: { kind: 'note', body: 'x' } });
  assert.equal(res.status, 404);
  assert.throws(() => C.open(R.accessFor(acct.user), lease2.id), /accounting edit access/);
  assert.equal((await client(srv.base, tenant.token)(`/app/collections/${c.id}`)).status, 404);
});

test('payment plan: schedule, progress from real payments, no late fees on plan rent, missed and completed', async () => {
  const c = C.openCaseFor(lease.id);
  const a = client(srv.base, acct.token);
  let res = await a(`/app/collections/${c.id}/plan`, { method: 'POST', form: { count: '50', frequency: 'monthly', first_due: day(0) } });
  assert.match(loc(res), /error=Installments: choose 1 to 36/);
  res = await a(`/app/collections/${c.id}/plan`, { method: 'POST', form: { count: '3', frequency: 'biweekly', first_due: day(0), down_payment: '400', grace_days: '2', terms: 'Pay on time to avoid eviction review.' } });
  assert.match(loc(res), /saved=1/);
  const plan = C.activePlan(lease.id);
  assert.equal(plan.total_cents, 240000);
  const inst = store.db.prepare('SELECT * FROM payment_plan_installments WHERE plan_id = ? ORDER BY seq').all(plan.id);
  assert.deepEqual(inst.map((i) => i.amount_cents), [40000, 66666, 66666, 66668]);
  assert.equal(inst.reduce((s, i) => s + i.amount_cents, 0), 240000);
  assert.deepEqual(inst.map((i) => i.due_date), [day(0), day(14), day(28), day(42)]);
  assert.equal(C.getCase(c.id).stage, 'plan');
  assert.throws(() => C.createPlan(adm, c.id, { count: 2, first_due: day(0) }), /already has an active payment plan/);

  // Late fees are not added to rent the plan covers.
  const before = store.db.prepare("SELECT COUNT(*) AS n FROM charges WHERE lease_id = ? AND kind = 'late_fee'").get(lease.id).n;
  accounting.applyLateFees();
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM charges WHERE lease_id = ? AND kind = 'late_fee'").get(lease.id).n, before);

  // A partial down payment, then the down payment in full.
  pay(lease.id, 25000);
  let st = C.planStatus(plan);
  assert.equal(st.paid_cents, 25000);
  assert.equal(st.installments[0].status, 'partial');
  pay(lease.id, 15000);
  st = C.planStatus(plan);
  assert.equal(st.installments[0].status, 'paid');
  assert.equal(st.installments[1].status, 'due');
  assert.ok(st.on_track);

  // Three weeks later, installment 2 (due day 14, grace 2) is missed.
  const later = day(21);
  st = C.planStatus(plan, later);
  assert.equal(st.installments[1].status, 'missed');
  assert.equal(st.behind_cents, 66666);
  const out = C.daily({ on: later });
  assert.equal(out.missed, 1);
  assert.equal(C.daily({ on: later }).missed, 0, 'a missed payment is reported once');
  assert.ok(store.db.prepare("SELECT 1 FROM collection_events WHERE case_id = ? AND kind = 'missed_installment'").get(c.id));
  assert.ok(store.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'payment_plan_missed'").get(tenant.user.id));
  assert.equal(C.register(adm, { stage: 'behind', on: later }).rows.length, 1);

  // The resident sees the plan in the portal.
  const portal = (await client(srv.base, tenant.token)('/app/portal')).text;
  assert.match(portal, /Your payment plan/);
  assert.match(portal, /Pay on time to avoid eviction review/);

  // Paying the rest completes the plan and closes the case.
  pay(lease.id, 200000);
  assert.ok(C.planStatus(plan).done);
  assert.equal(C.daily({ on: later }).completed, 1);
  assert.equal(store.db.prepare('SELECT status FROM payment_plans WHERE id = ?').get(plan.id).status, 'completed');
  const closed = C.getCase(c.id);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.outcome, 'plan_completed');
  assert.ok(balanced());
});

test('write-off to Bad debt balances and can be voided; cases close and reopen', async () => {
  const leaseAx = adm;
  const cid = C.open(leaseAx, lease2.id);
  assert.throws(() => C.writeOff(adm, cid, { amount: '1000', reason: 'x' }), /cannot write off more/);
  assert.throws(() => C.writeOff(adm, cid, { amount: '100' }), /give a reason/);
  const creditId = C.writeOff(adm, cid, { amount: '900', reason: 'Moved out, no forwarding address' });
  assert.equal(accounting.leaseBalance(lease2.id), 0);
  const badDebt = store.db.prepare(`SELECT SUM(l.debit_cents - l.credit_cents) AS s FROM journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE a.system_key = 'bad_debt' AND l.property_id = ?`).get(P2.id).s;
  assert.equal(badDebt, 90000);
  assert.ok(balanced());
  // Late fees do not apply to a written-off (credited) charge either: it is paid by the credit.
  assert.equal(store.db.prepare("SELECT status FROM charges WHERE lease_id = ? AND kind = 'rent'").get(lease2.id).status, 'paid');

  C.voidWriteOff(adm, cid, creditId);
  assert.equal(accounting.leaseBalance(lease2.id), 90000);
  assert.ok(balanced());

  assert.throws(() => C.close(adm, cid, { outcome: 'paid' }), /still has a balance/);
  C.writeOff(adm, cid, { amount: '900', reason: 'Uncollectable' });
  C.close(adm, cid, { outcome: 'written_off', body: 'Sent to file' });
  assert.equal(C.getCase(cid).status, 'closed');
  const a = client(srv.base, admin.token);
  assert.match((await a('/app/collections?stage=closed')).text, /Written off/);
  const res = await a(`/app/collections/${cid}/reopen`, { method: 'POST', form: {} });
  assert.match(loc(res), /saved=1/);
  assert.equal(C.getCase(cid).status, 'open');
  const page = (await a(`/app/collections/${cid}`)).text;
  assert.match(page, /Case reopened/);
  assert.match(page, /needs attorney review/);
  assert.ok(balanced());
});

test('the dashboard and menu point to collections; the needs-attention count includes due follow-ups', async () => {
  const cid = C.openCaseFor(lease2.id).id;
  store.db.prepare('UPDATE collection_cases SET next_action_on = ? WHERE id = ?').run(day(-1), cid);
  assert.ok(C.attentionCount([P.id, P2.id]) >= 1);
  const app = (await client(srv.base, admin.token)('/app')).text;
  assert.match(app, /href="\/app\/collections"/);
  assert.match(app, /Collection follow-ups due or plans behind/);
});
