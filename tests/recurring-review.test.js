'use strict';
// Recurring charges review: rent and every recurring charge with the last
// period billed, the next due and posting dates, and problems to look at.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const commercial = require('../lib/commercial');
const RR = require('../lib/recurring-review');

const { db } = store;
let srv; let admin; let adm; let P; let lease; let ended; let cam; let parking; let storage; let left; let mgr;
const ON = '2027-03-10';

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Rita'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Repeat Plaza', property_type: 'commercial', address_line1: '7 Cycle Ave', city: 'Albany', state: 'NY' });
  const u1 = R.create(adm, 'units', { property_id: P.id, unit_number: '100', status: 'occupied' });
  const u2 = R.create(adm, 'units', { property_id: P.id, unit_number: '200', status: 'vacant' });
  lease = R.create(adm, 'leases', { unit_id: u1.id, status: 'active', start_date: '2026-11-01', end_date: '2029-10-31', rent_cents: 400000 });
  ended = R.create(adm, 'leases', { unit_id: u2.id, status: 'ended', start_date: '2025-01-01', end_date: '2026-12-31', rent_cents: 100000 });
  for (const p of ['2027-02', '2027-03']) accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 400000, due_date: `${p}-01`, period: p });
  cam = commercial.addRecurring(lease.id, { category: 'cam', amount: '350.00', frequency: 'monthly', start_date: '2026-11-01' });
  accounting.createCharge({ lease_id: lease.id, kind: 'fee', amount_cents: 35000, due_date: '2027-01-01', period: '2027-01', category: 'cam', recurring_id: cam, account_key: commercial.CATEGORY_ACCOUNT.cam });
  parking = commercial.addRecurring(lease.id, { category: 'parking', amount: '300.00', frequency: 'quarterly', start_date: '2026-11-01' });
  accounting.createCharge({ lease_id: lease.id, kind: 'fee', amount_cents: 30000, due_date: '2027-02-01', period: '2027-02', category: 'parking', recurring_id: parking });
  storage = commercial.addRecurring(lease.id, { category: 'storage', amount: '50.00', frequency: 'monthly', start_date: '2026-11-01', end_date: '2027-04-30' });
  for (const p of ['2027-02', '2027-03']) accounting.createCharge({ lease_id: lease.id, kind: 'fee', amount_cents: 5000, due_date: `${p}-01`, period: p, category: 'storage', recurring_id: storage });
  left = commercial.addRecurring(ended.id, { category: 'pet', amount: '40.00', frequency: 'monthly', start_date: '2025-01-01' });
  mgr = makeUser('Moe'); R.grantRole(mgr.user.id, 'property_manager');
});
test.after(() => srv.close());

test('next due and posting dates, monthly equivalents and problems', () => {
  const out = RR.review([P.id], { on: ON });
  const row = (k) => out.rows.find((r) => r.key === k);
  const rent = row(`rent-${lease.id}`);
  assert.equal(rent.last.period, '2027-03');
  assert.deepEqual(rent.next, { period: '2027-04', due: '2027-04-01', post_on: '2027-03-27' });
  assert.deepEqual(rent.problems, []);
  // CAM: February was never billed and its posting day has passed.
  const c = row(`rc-${cam}`);
  assert.equal(c.next.period, '2027-02');
  assert.deepEqual(c.problems, ['late']);
  // Quarterly parking: billed in February, next in May.
  const pk = row(`rc-${parking}`);
  assert.equal(pk.next.period, '2027-05');
  assert.equal(pk.monthly_cents, 10000);
  assert.deepEqual(pk.problems, []);
  // Storage ends in April: next is April, and it ends soon.
  const st = row(`rc-${storage}`);
  assert.equal(st.next.period, '2027-04');
  assert.deepEqual(st.problems, ['ends_soon']);
  // A charge left on a lease that ended.
  const pet = row(`rc-${left}`);
  assert.deepEqual(pet.problems, ['lease_over']);
  assert.equal(pet.next, null);
  assert.ok(!row(`rent-${ended.id}`));
  assert.deepEqual(out.counts, { late: 1, ends_soon: 1, lease_over: 1 });
  const rentTotal = out.totals.find((t) => t.category === 'rent');
  assert.equal(rentTotal.monthly_cents, 400000);
  assert.ok(!out.totals.some((t) => t.category === 'pet'));
  // Once April is billed, nothing more is due after its end date.
  accounting.createCharge({ lease_id: lease.id, kind: 'fee', amount_cents: 5000, due_date: '2027-04-01', period: '2027-04', category: 'storage', recurring_id: storage });
  assert.equal(RR.review([P.id], { on: '2027-05-10' }).rows.find((r) => r.key === `rc-${storage}`).next, null);
});

test('the page lists, filters and downloads; stopping a charge follows roles', async () => {
  const a = client(srv.base, admin.token);
  const page = await a('/app/accounting/recurring');
  assert.equal(page.status, 200);
  assert.match(page.text, /Repeat Plaza · 100/);
  assert.match(page.text, /need a look/);
  const late = await a('/app/accounting/recurring?problem=lease_over');
  assert.match(late.text, /Pet rent/);
  assert.doesNotMatch(late.text, /<strong>Parking<\/strong>/);
  const csv = await a('/app/accounting/recurring?format=csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /"Repeat Plaza","200","\d+","Pet rent"/);
  // Someone without the property cannot stop it.
  const m = client(srv.base, mgr.token);
  assert.equal((await m(`/app/accounting/recurring/${left}/stop`, { method: 'POST', form: {} })).status, 404);
  assert.equal(db.prepare('SELECT active FROM lease_recurring_charges WHERE id = ?').get(left).active, 1);
  const stop = await a(`/app/accounting/recurring/${left}/stop`, { method: 'POST', form: { back: '?problem=lease_over' } });
  assert.equal(stop.status, 303);
  assert.match(stop.headers.get('location'), /problem=lease_over&done=stop/);
  assert.equal(db.prepare('SELECT active FROM lease_recurring_charges WHERE id = ?').get(left).active, 0);
  assert.ok(!RR.review([P.id], { on: ON }).rows.some((r) => r.key === `rc-${left}`));
  // The manager sees nothing of a property they do not manage.
  assert.doesNotMatch((await m('/app/accounting/recurring')).text, /Repeat Plaza/);
});
