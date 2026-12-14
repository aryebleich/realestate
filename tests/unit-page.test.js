'use strict';
// The unit page: who lives there, rent against market, balance, payments,
// repairs, equipment, inspections and lease history on one screen, with each
// section shown only to roles that cover it; vacancy for an empty unit; the
// edit form stays at ?tab=details.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const H = require('../lib/unit-hub');

const { db } = store;
let srv; let admin; let adm; let leasingU; let maint; let outsider; let P; let u1; let u2; let u3; let lease;
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Uma'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Spruce Lofts', property_type: 'multifamily', address_line1: '5 Spruce', city: 'Boise', state: 'ID' });
  u1 = R.create(adm, 'units', { property_id: P.id, unit_number: '101', bedrooms: 2, bathrooms: 1, area_sqft: 850, market_rent_cents: 160000, status: 'occupied' });
  u2 = R.create(adm, 'units', { property_id: P.id, unit_number: '102', bedrooms: 1, bathrooms: 1, market_rent_cents: 120000, status: 'vacant' });
  u3 = R.create(adm, 'units', { property_id: P.id, unit_number: '103', status: 'vacant' });
  const old = R.create(adm, 'leases', { unit_id: u1.id, status: 'ended', start_date: '2023-01-01', end_date: '2023-12-31', rent_cents: 140000 });
  lease = R.create(adm, 'leases', { unit_id: u1.id, status: 'active', start_date: day(-300), end_date: day(45), rent_cents: 150000, deposit_cents: 150000 });
  const r = R.create(adm, 'residents', { first_name: 'Ivy', last_name: 'Ito', email: 'ivy@example.com', phone: '208-555-0101' });
  R.addLeaseResident(adm, lease.id, { resident_id: r.id, role: 'primary' });
  const r0 = R.create(adm, 'residents', { first_name: 'Old', last_name: 'Tenant' });
  R.addLeaseResident(adm, old.id, { resident_id: r0.id });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 150000, due_date: day(-35), period: day(-35).slice(0, 7) });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 150000, due_date: day(-5), period: day(-5).slice(0, 7) });
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 150000, method: 'ach', received_on: day(-30) });
  R.create(adm, 'work_orders', { property_id: P.id, unit_id: u1.id, title: 'Leaky faucet', priority: 'high' });
  R.create(adm, 'assets', { property_id: P.id, unit_id: u1.id, kind: 'appliance', name: 'Dishwasher', installed_on: '2021-05-01' });
  R.create(adm, 'inspections', { property_id: P.id, unit_id: u1.id, kind: 'annual', scheduled_on: day(10) });
  leasingU = makeUser('Lina');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
  maint = makeUser('Mo');
  staff.assign(adm, maint.user.id, { role_id: roleId('maintenance_coordinator') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maint.user.id, P.id);
  outsider = makeUser('Oz');
});
test.after(() => srv.close());

test('an occupied unit: residents, rent against market, balance, payments, repairs, equipment, history', async () => {
  const page = (await client(srv.base, admin.token)(`/app/units/${u1.id}`)).text;
  assert.match(page, /<h1>Unit 101/);
  assert.match(page, /Ivy Ito/);
  assert.match(page, /ivy@example\.com/);
  assert.match(page, /\$100 below market/);
  assert.match(page, /45 days left/);
  assert.match(page, /Past due/);
  assert.match(page, /\$1,500/, 'one month is past due');
  assert.match(page, /Leaky faucet/);
  assert.match(page, /Dishwasher/);
  assert.match(page, /annual/);
  assert.match(page, /Old Tenant/, 'lease history');
  assert.match(page, /Unit 102 ›/, 'next unit link');
  assert.match(page, /1 of 3/);
  const h = H.forUnit(u1.id, { accounting: true, leasing: true, maintenance: true, tenants: true });
  assert.equal(h.lease.past_due_cents, 150000);
  assert.equal(h.lease.balance_cents, 150000);
  assert.equal(h.rentGap, 10000);
  assert.equal(h.history.length, 2);
});

test('a vacant unit shows days vacant and rent lost; the generic form stays at ?tab=details', async () => {
  const a = client(srv.base, admin.token);
  const page = (await a(`/app/units/${u2.id}`)).text;
  assert.match(page, /Vacant/);
  assert.match(page, /Nobody lives here right now/);
  assert.match(page, /New lease/);
  assert.match(page, /Rent asked for this unit/, 'added today: nothing lost yet');
  const details = (await a(`/app/units/${u2.id}?tab=details`)).text;
  assert.match(details, /Unit overview/);
  const res = await a(`/app/units/${u2.id}`, { method: 'POST', form: { property_id: String(P.id), unit_number: '102', bedrooms: '1', bathrooms: '1', market_rent_cents: '1250.00', status: 'vacant' } });
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /tab=details&saved=1/);
  assert.match((await a(`/app/units/${u3.id}`)).text, /Set it to track lost rent/);
});

test('sections follow the staff role; people with no access get nothing', async () => {
  const le = (await client(srv.base, leasingU.token)(`/app/units/${u1.id}`)).text;
  assert.match(le, /Ivy Ito/);
  assert.doesNotMatch(le, /Past due/, 'leasing agents have no accounting');
  assert.doesNotMatch(le, /Recent payments/);
  assert.doesNotMatch(le, /Leaky faucet/, 'nor maintenance');
  const mo = (await client(srv.base, maint.token)(`/app/units/${u1.id}`)).text;
  assert.match(mo, /Leaky faucet/);
  assert.match(mo, /Dishwasher/);
  assert.doesNotMatch(mo, /Recent payments/);
  assert.doesNotMatch(mo, /ivy@example\.com/, 'tenant contact details need the tenants section');
  assert.equal((await client(srv.base, outsider.token)(`/app/units/${u1.id}`)).status, 404);
});
