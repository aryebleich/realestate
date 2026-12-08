'use strict';
// Staff roles: built-in and custom roles limit each section of the
// workspace, the API and the operations pages.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const staff = require('../lib/staff');
const store = require('../db');

let srv;
const who = {};
const ids = {};
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;

test.before(async () => {
  srv = await startServer();
  who.admin = makeUser('Boss'); store.setUserRole(who.admin.user.id, 'admin'); who.admin.user.role = 'admin';
  const adm = R.accessFor(who.admin.user);
  for (const [name, key] of [['Mia', 'property_manager'], ['Leo', 'leasing_agent'], ['Cora', 'maintenance_coordinator'], ['Abe', 'accountant']]) {
    who[key] = makeUser(name);
    staff.assign(adm, who[key].user.id, { role_id: roleId(key), all_properties: '1' });
  }
  const p = R.create(adm, 'properties', { name: 'Elm Plaza', address_line1: '5 Elm', city: 'Austin', state: 'TX', purchase_price_cents: 90000000, mortgage_lender: 'Example Bank' });
  const u = R.create(adm, 'units', { property_id: p.id, unit_number: 'A', status: 'occupied' });
  const l = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2026-01-01', rent_cents: 100000 });
  const res = R.create(adm, 'residents', { first_name: 'Tess', last_name: 'Tenant', email: 'tess@example.com', phone: '555-0100' });
  R.addLeaseResident(adm, l.id, { resident_id: res.id });
  const wo = R.create(adm, 'work_orders', { property_id: p.id, unit_id: u.id, title: 'Broken blinds' });
  const pay = R.create(adm, 'payments', { lease_id: l.id, amount_cents: 100000, method: 'ach', received_on: '2026-02-01' });
  Object.assign(ids, { p: p.id, u: u.id, l: l.id, res: res.id, wo: wo.id, pay: pay.id });
});
test.after(() => srv.close());

const count = (key, resource) => R.list(R.accessFor(who[key].user), resource, {}).total;

test('the four built-in roles are installed and staff with "all properties" get new properties', () => {
  const keys = staff.listRoles().filter((r) => r.built_in).map((r) => r.key).sort();
  assert.deepEqual(keys, ['accountant', 'leasing_agent', 'maintenance_coordinator', 'property_manager']);
  const later = R.create(R.accessFor(who.admin.user), 'properties', { name: 'Later Lofts', address_line1: '7 Later', city: 'Austin' });
  assert.ok(R.manages(R.accessFor(who.property_manager.user), later.id));
});

test('each role sees only its sections', () => {
  // Leasing agent: leases and tenants, no money, no maintenance.
  assert.equal(count('leasing_agent', 'leases'), 1);
  assert.equal(count('leasing_agent', 'residents'), 1);
  assert.equal(count('leasing_agent', 'payments'), 0);
  assert.equal(count('leasing_agent', 'work_orders'), 0);
  // Maintenance coordinator: tickets only.
  assert.equal(count('maintenance_coordinator', 'work_orders'), 1);
  assert.equal(count('maintenance_coordinator', 'leases'), 0);
  assert.equal(count('maintenance_coordinator', 'residents'), 0);
  assert.equal(count('maintenance_coordinator', 'payments'), 0);
  // Accountant: money and leases for ledgers, but no tenant personal data.
  assert.equal(count('accountant', 'payments'), 1);
  assert.equal(count('accountant', 'leases'), 1);
  assert.equal(count('accountant', 'residents'), 0);
  // Everyone sees the property itself.
  for (const k of ['leasing_agent', 'maintenance_coordinator', 'accountant', 'property_manager']) assert.ok(count(k, 'properties') >= 1, k);
});

test("only admins, owners and roles with owner's financials see the owner's numbers", () => {
  const prop = (key) => R.present(R.accessFor(who[key].user), 'properties', R.get(R.accessFor(who[key].user), 'properties', ids.p));
  assert.equal(prop('property_manager').purchase_price_cents, undefined);
  assert.equal(prop('property_manager').mortgage_lender, undefined);
  assert.equal(prop('accountant').purchase_price_cents, 90000000);
  assert.equal(prop('admin').mortgage_lender, 'Example Bank');
  const pm = R.accessFor(who.property_manager.user);
  assert.throws(() => R.update(pm, 'properties', ids.p, { purchase_price_cents: 1 }), /purchase/i);
});

test('view-only sections cannot be changed, and ownership is not for staff', async () => {
  const acct = R.accessFor(who.accountant.user);
  assert.throws(() => R.create(acct, 'work_orders', { property_id: ids.p, title: 'Nope' }), (e) => e.status === 403);
  const pm = R.accessFor(who.property_manager.user);
  assert.throws(() => R.create(pm, 'owners', { name: 'Shadow LLC' }), (e) => e.status === 403);
  const api = await client(srv.base, who.property_manager.token)('/api/v1/owners', { method: 'POST', json: { name: 'Shadow LLC' } });
  assert.equal(api.status, 403);
});

test('operations pages follow the role', async () => {
  const get = (key, path) => client(srv.base, who[key].token)(path).then((r) => r.status);
  assert.equal(await get('leasing_agent', '/app/accounting'), 404);
  assert.equal(await get('leasing_agent', '/app/leasing'), 200);
  assert.equal(await get('maintenance_coordinator', '/app/maintenance'), 200);
  assert.equal(await get('maintenance_coordinator', '/app/leasing'), 404);
  assert.equal(await get('accountant', '/app/accounting'), 200);
  assert.equal(await get('accountant', `/app/residents/${ids.res}`), 404);
  const hub = await client(srv.base, who.maintenance_coordinator.token)(`/app/properties/${ids.p}`);
  assert.equal(hub.status, 200);
  assert.match(hub.text, /Open repairs/);
  assert.doesNotMatch(hub.text, /Collected this month/);
  assert.doesNotMatch(hub.text, /Recent bills/);
});

test('admins manage the team and custom roles; nobody else can', async () => {
  const adminGo = client(srv.base, who.admin.token);
  const page = await adminGo('/app/settings/team');
  assert.equal(page.status, 200);
  assert.match(page.text, /Leasing agent/);
  assert.equal((await client(srv.base, who.property_manager.token)('/app/settings/team')).status, 404);

  const made = await adminGo('/app/settings/team/roles', { method: 'POST', form: { name: 'Inspector', description: 'Looks only', perm_maintenance: 'view', perm_properties: 'view' } });
  assert.equal(made.status, 303);
  const inspector = staff.listRoles().find((r) => r.name === 'Inspector');
  assert.equal(inspector.permissions.maintenance, 'view');
  assert.equal(inspector.permissions.accounting, 'none');

  const ivy = makeUser('Ivy');
  assert.equal((await adminGo('/app/settings/team/members', { method: 'POST', form: { user_id: ivy.user.id, role_id: inspector.id, all_properties: '1' } })).status, 303);
  const ax = R.accessFor(ivy.user);
  assert.equal(ax.staff.name, 'Inspector');
  assert.equal(R.list(ax, 'work_orders', {}).total, 1);
  assert.throws(() => R.create(ax, 'work_orders', { property_id: ids.p, title: 'Nope' }), (e) => e.status === 403);

  const del = await adminGo(`/app/settings/team/roles/${inspector.id}/delete`, { method: 'POST', form: {} });
  assert.equal(del.status, 400, 'a role in use cannot be deleted');
  await adminGo(`/app/settings/team/members/${ivy.user.id}/remove`, { method: 'POST', form: {} });
  assert.equal(R.accessFor(ivy.user).staff, null);
  assert.equal((await adminGo(`/app/settings/team/roles/${inspector.id}/delete`, { method: 'POST', form: {} })).status, 303);
});
