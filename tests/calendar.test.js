'use strict';
// The calendar: every dated thing in one place, limited by the person's
// role (each event kind belongs to a role section) and by the properties
// they can open; owners see their own properties; residents and vendors
// have no calendar.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const Cal = require('../lib/calendar');

const { db } = store;
let srv; let admin; let adm; let ownerU; let leasingU; let maintU; let tenant; let P; let Q; let lease;
const month = new Date().toISOString().slice(0, 7);
const day = (n) => `${month}-${String(n).padStart(2, '0')}`;
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const types = (list) => [...new Set(list.map((e) => e.type))].sort();
const range = () => { const g = Cal.monthGrid(month); return [g.from, g.to]; };

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Cara'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Calendar Court', property_type: 'multifamily', address_line1: '1 Cal Ct', city: 'Akron', state: 'OH' });
  Q = R.create(adm, 'properties', { name: 'Other Place', property_type: 'single_family', address_line1: '2 Other', city: 'Akron', state: 'OH' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '1A', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: day(3), end_date: '2099-12-31', rent_cents: 100000 });
  R.create(adm, 'inspections', { property_id: P.id, kind: 'move_in', scheduled_on: day(5) });
  const wo = R.create(adm, 'work_orders', { property_id: P.id, title: 'Fix sink' });
  db.prepare('UPDATE work_orders SET due_by = ? WHERE id = ?').run(day(6), wo.id); // set by response-time rules
  R.create(adm, 'property_taxes', { property_id: P.id, tax_year: 2026, first_due_on: day(10), first_amount_cents: 120000 });
  R.create(adm, 'property_policies', { property_id: P.id, carrier: 'Safe Mutual', renews_on: day(12) });
  R.create(adm, 'loans', { property_id: P.id, lender: 'Akron Bank', balance_cents: 100000, maturity_on: day(14) });
  R.create(adm, 'tasks', { property_id: P.id, title: 'Call the roofer', due_on: day(8) });
  // The other property: only the admin sees it.
  R.create(adm, 'inspections', { property_id: Q.id, kind: 'annual', scheduled_on: day(5) });

  ownerU = makeUser('Olga');
  const o = R.create(adm, 'owners', { name: 'Calendar Court LLC', entity_type: 'llc' });
  db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, o.id);
  R.grantRole(ownerU.user.id, 'owner');
  db.prepare('INSERT INTO property_ownerships (property_id, owner_id, ownership_pct) VALUES (?, ?, 100)').run(P.id, o.id);

  leasingU = makeUser('Leo');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  maintU = makeUser('Mia');
  staff.assign(adm, maintU.user.id, { role_id: roleId('maintenance_coordinator') });
  for (const x of [leasingU, maintU]) db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(x.user.id, P.id);

  tenant = makeUser('Tia');
  R.grantRole(tenant.user.id, 'resident');
});
test.after(() => srv.close());

test('the admin sees every kind of event at every property, soonest first', () => {
  const list = Cal.events(adm, ...range());
  assert.deepEqual(types(list), ['inspection', 'insurance', 'lease_start', 'loan', 'repair', 'task', 'tax']);
  assert.equal(list.filter((e) => e.type === 'inspection').length, 2, 'both properties');
  const dates = list.map((e) => e.date);
  assert.deepEqual(dates, [...dates].sort());
  const tax = list.find((e) => e.type === 'tax');
  assert.equal(tax.amount_cents, 120000);
  assert.match(tax.href, /^\/app\/property_taxes\/\d+$/);
});

test('one property, and one group of event kinds', () => {
  const one = Cal.events(adm, ...range(), { propertyId: Q.id });
  assert.deepEqual(types(one), ['inspection']);
  const money = Cal.events(adm, ...range(), { types: ['tax', 'insurance', 'loan'] });
  assert.deepEqual(types(money), ['insurance', 'loan', 'tax']);
});

test('staff see their role sections at their properties only', () => {
  const leasing = Cal.events(R.accessFor(leasingU.user), ...range());
  assert.ok(types(leasing).includes('lease_start'));
  for (const t of ['tax', 'insurance', 'loan', 'inspection', 'repair']) assert.ok(!types(leasing).includes(t), `leasing agent does not see ${t}`);
  const maint = Cal.events(R.accessFor(maintU.user), ...range());
  assert.ok(types(maint).includes('inspection') && types(maint).includes('repair'));
  assert.equal(maint.filter((e) => e.type === 'inspection').length, 1, 'not the other property');
  for (const t of ['tax', 'insurance', 'loan']) assert.ok(!types(maint).includes(t), `maintenance does not see ${t}`);
});

test("owners see their own property's dates, not staff to-dos", () => {
  const ax = R.accessFor(ownerU.user);
  assert.ok(Cal.canUse(ax));
  const list = Cal.events(ax, ...range());
  for (const t of ['tax', 'insurance', 'loan', 'lease_start']) assert.ok(types(list).includes(t), `owner sees ${t}`);
  assert.ok(!types(list).includes('task'));
  assert.ok(list.every((e) => e.sub !== 'Other Place'));
  assert.ok(!Cal.typesFor(ax).some((t) => t.key === 'task'));
});

test('bad ranges are refused; the month grid starts on Sunday', () => {
  assert.throws(() => Cal.events(adm, '2026-01-10', '2026-01-01'), /valid date range/);
  assert.throws(() => Cal.events(adm, '2026-01-01', '2026-12-31'), /Up to 100 days/);
  assert.throws(() => Cal.events(adm, '2026-02-31x', '2026-03-01'), /valid date range/);
  const g = Cal.monthGrid('2026-02');
  assert.equal(g.from, '2026-02-01', 'February 2026 starts on a Sunday');
  assert.equal(g.to, '2026-02-28');
  assert.equal(g.weeks.length, 4);
  const m = Cal.monthGrid('2026-03');
  assert.equal(new Date(`${m.from}T00:00:00Z`).getUTCDay(), 0);
  assert.equal(m.weeks.flat().filter((d) => d.inMonth).length, 31);
});

test('the calendar page: by role, filters, and no calendar for residents', async () => {
  const page = (await client(srv.base, admin.token)(`/app/calendar?month=${month}`));
  assert.equal(page.status, 200);
  assert.match(page.text, /Insurance renews: Safe Mutual/);
  assert.match(page.text, /Other Place/);
  const filtered = await client(srv.base, admin.token)(`/app/calendar?month=${month}&group=owner&property=${P.id}`);
  assert.match(filtered.text, /Loan matures: Akron Bank/);
  assert.doesNotMatch(filtered.text, /Fix sink/);
  const agent = await client(srv.base, leasingU.token)(`/app/calendar?month=${month}`);
  assert.equal(agent.status, 200);
  assert.match(agent.text, /Lease starts/);
  assert.doesNotMatch(agent.text, /Safe Mutual|Akron Bank/);
  // A filter the person may not use is ignored, not obeyed.
  const sneaky = await client(srv.base, leasingU.token)(`/app/calendar?month=${month}&group=owner&property=${Q.id}`);
  assert.doesNotMatch(sneaky.text, /Safe Mutual|Akron Bank|Other Place/);
  const bad = await client(srv.base, admin.token)('/app/calendar?month=2026-13');
  assert.equal(bad.status, 200, 'a bad month falls back to this month');
  assert.equal((await client(srv.base, tenant.token)('/app/calendar')).status, 404);
  assert.equal((await client(srv.base)('/app/calendar')).status, 303);
});

test('a lease that ends this month shows on its end date', () => {
  R.update(adm, 'leases', lease.id, { end_date: day(20) });
  const list = Cal.events(adm, ...range(), { types: ['lease_end'] });
  assert.equal(list.length, 1);
  assert.equal(list[0].date, day(20));
});
