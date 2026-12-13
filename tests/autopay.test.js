'use strict';
// Autopay (Stripe ACH adapter) with a recorded stand-in for Stripe: setup on
// Stripe's page, the signed webhook switches it on, the daily run pulls the
// balance up to the limit, payments post once (the ledger balances), failures
// notify and pause after two, roles, and nothing shows without Stripe keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const A = require('../lib/autopay');

const { db } = store;
const KEYS = { STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' };
let srv; let adm; let tenant; let other; let acct; let leasingU; let lease; let pi = 0;
const calls = [];
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const sameDayNextMonth = (k) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + k); return d.toISOString().slice(0, 10); };
const balanced = () => { const tb = accounting.trialBalance({ asOf: '2099-12-31' }); return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0); };
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const notes = (uid, kind) => db.prepare('SELECT * FROM notifications WHERE user_id = ? AND kind = ?').all(uid, kind);

async function hook(event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', KEYS.STRIPE_WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return fetch(`${srv.base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body });
}

test.before(async () => {
  Object.assign(process.env, KEYS);
  A.adapter.fetch = async (url, opts) => {
    const body = opts.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : {};
    calls.push({ url, method: opts.method, body, key: opts.headers['idempotency-key'] });
    const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (url.endsWith('/customers')) return ok({ id: 'cus_1' });
    if (url.endsWith('/checkout/sessions')) return ok({ id: 'cs_setup_1', url: 'https://checkout.stripe.com/c/setup/cs_setup_1' });
    if (url.includes('/setup_intents/seti_1')) return ok({ id: 'seti_1', payment_method: { id: 'pm_1', us_bank_account: { bank_name: 'Test Bank', last4: '6789' } } });
    if (url.endsWith('/payment_intents')) return ok({ id: `pi_${++pi}`, status: 'processing', amount: Number(body.amount), metadata: { autopay_attempt_id: body['metadata[autopay_attempt_id]'] } });
    return new Response('{}', { status: 404 });
  };
  srv = await startServer();
  const admin = makeUser('Ada'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  const P = R.create(adm, 'properties', { name: 'Elm Court', property_type: 'multifamily', address_line1: '3 Elm', city: 'Troy', state: 'NY' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '7', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2026-01-01', end_date: '2030-12-31', rent_cents: 150000, rent_due_day: 1 });
  tenant = makeUser('Tia');
  const r = R.create(adm, 'residents', { first_name: 'Tia', last_name: 'Ross', email: 'tia-ap@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, r.id);
  R.grantRole(tenant.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  other = makeUser('Oz'); R.grantRole(other.user.id, 'resident');
  acct = makeUser('Acy');
  staff.assign(adm, acct.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'accountant'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acct.user.id, P.id);
  leasingU = makeUser('Lee');
  staff.assign(adm, leasingU.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'leasing_agent'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 150000, due_date: day(-3), period: day(-3).slice(0, 7) });
});
test.after(() => { srv.close(); for (const k of Object.keys(KEYS)) delete process.env[k]; });

test('setup: the tenant saves a bank account on Stripe\'s page and the signed webhook turns autopay on', async () => {
  const t = client(srv.base, tenant.token);
  assert.match((await t('/app/portal')).text, /Save a bank account and turn on/);
  let res = await t('/app/portal/autopay', { method: 'POST', form: { lease_id: String(lease.id), pay_day: '31', max_amount: '1500' } });
  assert.match(loc(res), /Day: choose 1 to 28/);
  res = await t('/app/portal/autopay', { method: 'POST', form: { lease_id: String(lease.id), pay_day: String(Number(accounting.today().slice(8, 10)) > 28 ? 28 : Number(accounting.today().slice(8, 10))), max_amount: '1,000' } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), 'https://checkout.stripe.com/c/setup/cs_setup_1');
  const setup = calls.find((c) => c.url.endsWith('/checkout/sessions')).body;
  assert.equal(setup.mode, 'setup');
  assert.equal(setup['payment_method_types[0]'], 'us_bank_account');
  assert.equal(setup.customer, 'cus_1');
  // Someone else's lease is refused.
  assert.match(loc(await client(srv.base, other.token)('/app/portal/autopay', { method: 'POST', form: { lease_id: String(lease.id), pay_day: '1', max_amount: '100' } })), /error|Not found/);

  const e = db.prepare('SELECT * FROM autopay_enrollments WHERE lease_id = ?').get(lease.id);
  assert.equal(e.status, 'pending_setup');
  assert.equal((await hook({ type: 'checkout.session.completed', data: { object: { id: 'cs_setup_1', mode: 'setup', setup_intent: 'seti_1', metadata: { autopay_enrollment_id: String(e.id) } } } })).status, 200);
  const on = A.getEnrollment(e.id);
  assert.equal(on.status, 'active');
  assert.equal(on.payment_method_id, 'pm_1');
  assert.equal(on.last4, '6789');
  assert.equal(notes(tenant.user.id, 'autopay').length, 1);
  assert.match((await t('/app/portal')).text, /Test Bank ····6789/);
});

test('the daily run pulls the balance up to the limit; the bank\'s confirmation posts the payment once', async () => {
  const e = db.prepare("SELECT * FROM autopay_enrollments WHERE lease_id = ? AND status = 'active'").get(lease.id);
  if (e.pay_day !== Number(accounting.today().slice(8, 10))) db.prepare('UPDATE autopay_enrollments SET pay_day = ? WHERE id = ?').run(Number(accounting.today().slice(8, 10)) > 28 ? 28 : Number(accounting.today().slice(8, 10)), e.id);
  const on = `${accounting.today().slice(0, 8)}${String(A.getEnrollment(e.id).pay_day).padStart(2, '0')}`;
  const out = await A.run({ on });
  assert.deepEqual(out, { due: 1, started: 1, skipped: 0, failed: 0 });
  const req = calls.filter((c) => c.url.endsWith('/payment_intents')).pop();
  assert.equal(req.body.amount, '100000', 'limited to $1,000 of the $1,500 owed');
  assert.equal(req.body.off_session, 'true');
  assert.match(req.key, /^autopay-attempt-\d+$/);
  assert.equal(notes(tenant.user.id, 'autopay').filter((n) => /over your limit/.test(n.title)).length, 1);
  assert.deepEqual(await A.run({ on }), { due: 1, started: 0, skipped: 0, failed: 0 }, 'never twice on one day');
  const a = db.prepare('SELECT * FROM autopay_attempts WHERE enrollment_id = ?').get(e.id);
  assert.equal(a.status, 'processing');
  assert.equal(accounting.leaseBalance(lease.id), 150000, 'nothing posted until the bank confirms');
  const event = { type: 'payment_intent.succeeded', data: { object: { id: a.provider_intent_id, amount: 100000, metadata: { autopay_attempt_id: String(a.id) } } } };
  assert.equal((await hook(event)).status, 200);
  assert.equal((await hook(event)).status, 200, 'replays are harmless');
  assert.equal(accounting.leaseBalance(lease.id), 50000);
  const pay = db.prepare('SELECT * FROM payments WHERE provider_payment_id = ?').all(a.provider_intent_id);
  assert.equal(pay.length, 1);
  assert.equal(pay[0].method, 'ach');
  assert.equal(pay[0].memo, 'Autopay');
  assert.ok(balanced(), 'debits equal credits');
});

test('failures notify the tenant and staff; two in a row pause autopay', async () => {
  const e = db.prepare("SELECT * FROM autopay_enrollments WHERE lease_id = ? AND status = 'active'").get(lease.id);
  for (const k of [1, 2]) {
    const on = sameDayNextMonth(k).slice(0, 8) + String(e.pay_day).padStart(2, '0');
    const out = await A.run({ on });
    assert.equal(out.started, 1);
    const a = db.prepare('SELECT * FROM autopay_attempts WHERE enrollment_id = ? ORDER BY id DESC').get(e.id);
    assert.equal(a.amount_cents, 50000, 'the remaining balance');
    await hook({ type: 'payment_intent.payment_failed', data: { object: { id: a.provider_intent_id, last_payment_error: { message: 'Insufficient funds' }, metadata: { autopay_attempt_id: String(a.id) } } } });
    assert.equal(db.prepare('SELECT status FROM autopay_attempts WHERE id = ?').get(a.id).status, 'failed');
  }
  const after = A.getEnrollment(e.id);
  assert.equal(after.status, 'paused');
  assert.match(after.paused_reason, /2 failed payments/);
  assert.equal(notes(tenant.user.id, 'autopay_failed').length, 2);
  assert.equal(notes(acct.user.id, 'autopay_failed').length, 2);
  assert.equal(accounting.leaseBalance(lease.id), 50000, 'failed debits post nothing');
  assert.ok(balanced());
});

test('tenants change their own autopay only; staff with Money access see it; off without Stripe', async () => {
  const e = db.prepare("SELECT * FROM autopay_enrollments WHERE lease_id = ? AND status != 'cancelled'").get(lease.id);
  const t = client(srv.base, tenant.token);
  assert.equal((await client(srv.base, other.token)(`/app/portal/autopay/${e.id}/cancel`, { method: 'POST' })).status, 404);
  await t(`/app/portal/autopay/${e.id}/resume`, { method: 'POST' });
  assert.equal(A.getEnrollment(e.id).status, 'active');
  assert.match(loc(await t(`/app/portal/autopay/${e.id}/update`, { method: 'POST', form: { pay_day: '5', max_amount: '999999' } })), /at most/);
  await t(`/app/portal/autopay/${e.id}/update`, { method: 'POST', form: { pay_day: '5', max_amount: '1600' } });
  assert.equal(A.getEnrollment(e.id).max_cents, 160000);
  const page = (await client(srv.base, acct.token)('/app/autopay')).text;
  assert.match(page, /Tia/);
  assert.match(page, /Test Bank ····6789/);
  assert.match(page, /Insufficient funds/);
  assert.equal((await client(srv.base, leasingU.token)('/app/autopay')).status, 404);
  await t(`/app/portal/autopay/${e.id}/cancel`, { method: 'POST' });
  assert.equal(A.getEnrollment(e.id).status, 'cancelled');
  for (const k of Object.keys(KEYS)) delete process.env[k];
  try {
    assert.equal(await A.run(), 'off');
    assert.doesNotMatch((await t('/app/portal')).text, /id="autopay"/);
    assert.match((await client(srv.base, acct.token)('/app/autopay')).text, /not set up on this server/);
  } finally { Object.assign(process.env, KEYS); }
});
