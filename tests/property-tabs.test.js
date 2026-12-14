'use strict';
// Property tabs: each keeps its own address (?tab=), shows the full list for
// its area, and only appears for roles that cover that area; a tab someone may
// not see falls back to the overview. The details tab carries the same tabs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const PH = require('../lib/property-hub');

const { db } = store;
let srv; let admin; let adm; let leasingU; let P;
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Tab'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Willow Court', property_type: 'multifamily', address_line1: '8 Willow', city: 'Tulsa', state: 'OK' });
  const u1 = R.create(adm, 'units', { property_id: P.id, unit_number: '1', bedrooms: 2, bathrooms: 1, market_rent_cents: 130000, status: 'occupied' });
  const u2 = R.create(adm, 'units', { property_id: P.id, unit_number: '2', status: 'vacant' });
  const l = R.create(adm, 'leases', { unit_id: u1.id, status: 'active', start_date: day(-200), end_date: day(160), rent_cents: 125000, deposit_cents: 125000 });
  const r = R.create(adm, 'residents', { first_name: 'Wes', last_name: 'Wong' });
  R.addLeaseResident(adm, l.id, { resident_id: r.id });
  const past = R.create(adm, 'leases', { unit_id: u2.id, status: 'ended', start_date: '2024-01-01', end_date: '2024-12-31', rent_cents: 99000 });
  R.addLeaseResident(adm, past.id, { resident_id: R.create(adm, 'residents', { first_name: 'Pat', last_name: 'Past' }).id });
  R.create(adm, 'leases', { unit_id: u2.id, status: 'draft', start_date: day(20), end_date: day(385), rent_cents: 110000 });
  accounting.createCharge({ lease_id: l.id, kind: 'rent', amount_cents: 125000, due_date: day(-10), period: day(-10).slice(0, 7) });
  R.create(adm, 'work_orders', { property_id: P.id, unit_id: u1.id, title: 'Broken blinds' });
  R.create(adm, 'assets', { property_id: P.id, kind: 'roof', name: 'Main roof' });
  leasingU = makeUser('Lee');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
});
test.after(() => srv.close());

test('each tab has its own address and its full list', async () => {
  const a = client(srv.base, admin.token);
  const over = (await a(`/app/properties/${P.id}`)).text;
  assert.match(over, /class="prop-tabs"/);
  assert.match(over, /aria-current="page" class="on">Overview/);
  const units = (await a(`/app/properties/${P.id}?tab=units`)).text;
  assert.match(units, /aria-current="page" class="on">Units/);
  assert.match(units, /Wes Wong/);
  assert.match(units, /\$1,250/);
  assert.match(units, /Download rent roll/);
  const leases = (await a(`/app/properties/${P.id}?tab=leases`)).text;
  assert.match(leases, /Current leases/);
  assert.match(leases, /Waiting to start or be signed/);
  assert.match(leases, /Pat Past/);
  assert.match(leases, /\/ledger">\$1,250/, 'balance shown for accounting roles');
  const money = (await a(`/app/properties/${P.id}?tab=money`)).text;
  assert.match(money, /Last 12 months/);
  assert.equal(PH.moneyTab(P.id).months.length, 12);
  assert.equal(PH.moneyTab(P.id).totals.income, 125000, 'the rent charge is income');
  const repairs = (await a(`/app/properties/${P.id}?tab=repairs`)).text;
  assert.match(repairs, /Broken blinds/);
  assert.match(repairs, /Main roof/);
  const details = (await a(`/app/properties/${P.id}?tab=details`)).text;
  assert.match(details, /class="prop-tabs"/);
  assert.match(details, /aria-current="page" class="on">Edit details/);
});

test('tabs follow the staff role; a hidden tab falls back to the overview', async () => {
  const le = client(srv.base, leasingU.token);
  const over = (await le(`/app/properties/${P.id}`)).text;
  assert.match(over, />Leases</);
  assert.doesNotMatch(over, /tab=money"/);
  assert.doesNotMatch(over, /tab=repairs"/);
  const money = (await le(`/app/properties/${P.id}?tab=money`)).text;
  assert.match(money, /aria-current="page" class="on">Overview/);
  assert.doesNotMatch(money, /Last 12 months/);
  const leases = (await le(`/app/properties/${P.id}?tab=leases`)).text;
  assert.match(leases, /Wes Wong/);
  assert.doesNotMatch(leases, /\/ledger">/, 'no balances without accounting');
  assert.match((await le(`/app/properties/${P.id}?tab=bogus`)).text, /aria-current="page" class="on">Overview/);
});
