'use strict';
// Commercial lease terms: recurring NNN/CAM charges, rent escalations,
// stepped and free rent, and critical date reminders. Ledger must balance.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const C = require('../lib/commercial');

let srv;
const who = {};
let adm;
let P;
test.before(async () => {
  srv = await startServer();
  who.admin = makeUser('Cam'); store.setUserRole(who.admin.user.id, 'admin'); who.admin.user.role = 'admin';
  adm = R.accessFor(who.admin.user);
  P = R.create(adm, 'properties', { name: 'Retail Row', property_type: 'commercial', address_line1: '1 Market', city: 'Dallas', state: 'TX' });
});
test.after(() => srv.close());

let unitNo = 0;
function lease(extra) {
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: `S${++unitNo}`, status: 'occupied' });
  return R.create(adm, 'leases', { unit_id: u.id, status: 'active', lease_type: 'nnn', rentable_sqft: 2400, pro_rata_share_pct: 12.5, ...extra });
}
const charges = (leaseId) => store.db.prepare("SELECT c.*, a.system_key FROM charges c JOIN gl_accounts a ON a.id = c.account_id WHERE c.lease_id = ? AND c.status != 'void' ORDER BY c.due_date, c.id").all(leaseId);
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};

test('NNN recurring charges bill monthly, quarterly and yearly to recovery accounts, once', () => {
  const l = lease({ start_date: '2026-01-01', end_date: '2030-12-31', rent_cents: 500000 });
  C.addRecurring(l.id, { category: 'cam', amount: '800', frequency: 'monthly', start_date: '2026-01-01' });
  C.addRecurring(l.id, { category: 'tax', amount: '1,200.00', frequency: 'quarterly', start_date: '2026-01-01' });
  C.addRecurring(l.id, { category: 'insurance', amount: '2400', frequency: 'annually', start_date: '2026-01-01' });
  for (const on of ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01']) {
    accounting.postRentCharges({ on });
    C.postRecurringCharges({ on });
    C.postRecurringCharges({ on }); // idempotent
  }
  const rows = charges(l.id);
  const by = (k) => rows.filter((c) => c.category === k);
  assert.equal(rows.filter((c) => c.kind === 'rent').length, 4);
  assert.equal(by('cam').length, 4);
  assert.equal(by('tax').length, 2, 'quarterly: January and April');
  assert.equal(by('insurance').length, 1, 'yearly: January only');
  assert.ok(by('cam').every((c) => c.system_key === 'cam_recovery' && c.amount_cents === 80000));
  assert.equal(by('tax')[0].system_key, 'tax_recovery');
  assert.equal(C.monthlyRecurring(l.id), 80000 + 40000 + 20000);
  assert.ok(balanced(), 'the books balance');
});

test('annual escalations raise rent on the anniversary; earlier months keep the old rent', () => {
  const l = lease({ start_date: '2026-01-01', end_date: '2028-12-31', rent_cents: 500000 });
  const added = C.addAnnualEscalations(R.get(adm, 'leases', l.id), { method: 'percent', value: '3' });
  assert.equal(added.length, 2, '2027-01-01 and 2028-01-01');
  assert.equal(C.applyRentSteps({ on: '2026-12-28' }) >= 1, true);
  assert.equal(R.get(adm, 'leases', l.id).rent_cents, 515000);
  accounting.postRentCharges({ on: '2026-12-01' });
  accounting.postRentCharges({ on: '2027-01-01' });
  const rent = charges(l.id).filter((c) => c.kind === 'rent');
  assert.equal(rent.find((c) => c.period === '2026-12').amount_cents, 500000, 'December is still the old rent');
  assert.equal(rent.find((c) => c.period === '2027-01').amount_cents, 515000);
  const sched = C.schedule(R.get(adm, 'leases', l.id));
  assert.deepEqual(sched.map((s) => s.rent_cents), [500000, 515000, 530450]);
  assert.throws(() => C.addStep(l.id, { effective_date: '2027-02-15', method: 'percent', value: 2 }), /first of a month/);
});

test('free rent months post no rent, then rent resumes', () => {
  const l = lease({ start_date: '2026-03-01', end_date: '2031-02-28', rent_cents: 400000 });
  C.addStep(l.id, { effective_date: '2026-03-01', method: 'fixed', value: '0', note: 'free rent' });
  C.addStep(l.id, { effective_date: '2026-05-01', method: 'fixed', value: '4000' });
  for (const on of ['2026-03-01', '2026-04-01', '2026-05-01']) { C.applyRentSteps({ on }); accounting.postRentCharges({ on }); }
  const rent = charges(l.id).filter((c) => c.kind === 'rent');
  assert.deepEqual(rent.map((c) => c.period), ['2026-05']);
  assert.equal(rent[0].amount_cents, 400000);
});

test('critical dates remind the property staff once, and show on the property page', async () => {
  const mgr = makeUser('Kim');
  staff.assign(adm, mgr.user.id, { role_id: store.db.prepare("SELECT id FROM staff_roles WHERE key = 'property_manager'").get().id, all_properties: '1' });
  const soon = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const l = lease({ start_date: '2026-01-01', end_date: '2031-12-31', rent_cents: 300000 });
  C.addCriticalDate(l.id, { kind: 'renewal_option', due_date: soon, remind_days: 60, description: '5-year option' });
  assert.equal(C.remindCritical(), 1);
  assert.equal(C.remindCritical(), 0, 'only once');
  const n = store.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'critical_date'").get(mgr.user.id).n;
  assert.equal(n, 1);
  const page = await client(srv.base, mgr.token)(`/app/properties/${P.id}`);
  assert.match(page.text, /Renewal option/);
});

test('the lease terms page shows the schedule and lets managers add terms; maintenance staff cannot open it', async () => {
  const l = lease({ start_date: '2026-01-01', end_date: '2029-12-31', rent_cents: 250000 });
  const mgr = makeUser('Max');
  staff.assign(adm, mgr.user.id, { role_id: store.db.prepare("SELECT id FROM staff_roles WHERE key = 'property_manager'").get().id, all_properties: '1' });
  const go = client(srv.base, mgr.token);
  assert.equal((await go(`/app/leases/${l.id}/terms/recurring`, { method: 'POST', form: { category: 'parking', amount: '150', frequency: 'monthly', start_date: '2026-01-01' } })).status, 303);
  assert.equal((await go(`/app/leases/${l.id}/terms/escalations`, { method: 'POST', form: { method: 'percent', value: '2.5', every_months: '12' } })).status, 303);
  const page = await go(`/app/leases/${l.id}/terms`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Parking/);
  assert.match(page.text, /Increase of 2.5%/);
  assert.match(page.text, /Triple net \(NNN\)/);
  const tech = makeUser('Tia');
  staff.assign(adm, tech.user.id, { role_id: store.db.prepare("SELECT id FROM staff_roles WHERE key = 'maintenance_coordinator'").get().id, all_properties: '1' });
  assert.equal((await client(srv.base, tech.token)(`/app/leases/${l.id}/terms`)).status, 404);
});
