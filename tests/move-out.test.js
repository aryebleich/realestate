'use strict';
// Notice to move out: the tenant gives notice in the portal with a forwarding
// address; the lease is marked "notice" and leasing staff are told; staff
// acknowledge it (lease end date, move-out inspection) or record a withdrawal,
// which puts the lease back. The deposit return is prefilled from the notice.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const MO = require('../lib/move-out');

const { db } = store;
let srv; let admin; let adm; let tenantU; let otherU; let P; let U; let lease;
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Mia'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Leaving Lane', property_type: 'multifamily', address_line1: '9 Exit Rd', city: 'Albany', state: 'NY' });
  U = R.create(adm, 'units', { property_id: P.id, unit_number: '2B', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: U.id, status: 'active', start_date: day(-300), end_date: day(65), rent_cents: 150000, deposit_cents: 150000 });
  tenantU = makeUser('Noa'); R.grantRole(tenantU.user.id, 'resident');
  const res = R.create(adm, 'residents', { first_name: 'Noa', last_name: 'Tenant', email: 'noa@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenantU.user.id, res.id);
  R.addLeaseResident(adm, lease.id, { resident_id: res.id, role: 'primary' });
  otherU = makeUser('Oz'); R.grantRole(otherU.user.id, 'resident');
});
test.after(() => srv.close());

test('the tenant gives notice in the portal; staff are told and can withdraw it for them', async () => {
  const t = client(srv.base, tenantU.token);
  const portal = (await t('/app/portal')).text;
  assert.match(portal, /Moving out\?/);
  assert.match(portal, /Give notice to move out/);
  // Checks: the box, a date, a forwarding address, someone else's lease.
  assert.match(loc(await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(30), forwarding_address: '1 New St' } })), /Tick the box/);
  assert.match(loc(await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(-1), forwarding_address: '1 New St', confirm: '1' } })), /today or later/);
  assert.match(loc(await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(30), forwarding_address: ' ', confirm: '1' } })), /Forwarding address/);
  assert.equal((await client(srv.base, otherU.token)(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(30), forwarding_address: 'x', confirm: '1' } })).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM move_out_notices').get().n, 0);

  const ok = await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(30), forwarding_address: '1 New St\nAlbany NY', reason: 'buying', note: 'Thanks for everything', confirm: '1' } });
  assert.match(loc(ok), /moveout=given/);
  const n = MO.openFor(lease.id);
  assert.equal(n.status, 'received');
  assert.equal(n.lease_status_before, 'active');
  assert.equal(db.prepare('SELECT status FROM leases WHERE id = ?').get(lease.id).status, 'notice');
  assert.deepEqual(MO.facts(n), { days: 30, early: true, leaseEnd: day(65) });
  const told = db.prepare("SELECT * FROM notifications WHERE user_id = ? AND kind = 'move_out_notice'").get(admin.user.id);
  assert.match(told.body, /30 days' notice, before the lease ends/);
  assert.match(told.body, /Buying a home/);
  // A second notice is refused.
  assert.match(loc(await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(40), forwarding_address: 'x', confirm: '1' } })), /already given/);
  const after = (await t('/app/portal?moveout=given')).text;
  assert.match(after, /waiting for the office to confirm/);
  assert.match(after, /before your lease ends/);

  // Staff see it in the list, on the lease and on its own page.
  const a = client(srv.base, admin.token);
  assert.match((await a('/app/move_out_notices')).text, new RegExp(day(30)));
  assert.match((await a(`/app/leases/${lease.id}`)).text, /Move-out notice \(/);
  const page = (await a(`/app/move_out_notices/${n.id}`)).text;
  assert.match(page, /30 days&#39; notice|30 days' notice/);
  assert.match(page, /Acknowledge and schedule the move-out inspection/);

  // The tenant withdraws it: the lease goes back to active.
  assert.match(loc(await t(`/app/portal/move-out/notice/${n.id}/withdraw`, { method: 'POST', form: {} })), /moveout=withdrawn/);
  assert.equal(MO.get(n.id).status, 'withdrawn');
  assert.equal(db.prepare('SELECT status FROM leases WHERE id = ?').get(lease.id).status, 'active');
});

test('staff acknowledge: the lease end date moves, a move-out inspection is scheduled, the deposit return is prefilled', async () => {
  const t = client(srv.base, tenantU.token);
  await t(`/app/portal/move-out/${lease.id}`, { method: 'POST', form: { move_out_on: day(45), forwarding_address: '5 Elm Ave', confirm: '1' } });
  const n = MO.openFor(lease.id);
  const a = client(srv.base, admin.token);
  const res = await a(`/app/move_out_notices/${n.id}/acknowledge`, { method: 'POST', form: { set_end_date: '1', staff_note: 'Keys go to the office' } });
  assert.equal(res.status, 303);
  const after = MO.get(n.id);
  assert.equal(after.status, 'acknowledged');
  assert.equal(after.staff_note, 'Keys go to the office');
  assert.equal(db.prepare('SELECT end_date, status FROM leases WHERE id = ?').get(lease.id).end_date, day(45));
  const insp = db.prepare("SELECT * FROM inspections WHERE unit_id = ? AND kind = 'move_out'").all(U.id);
  assert.equal(insp.length, 1);
  assert.equal(insp[0].scheduled_on, day(45));
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'move_out_ack'").get(tenantU.user.id));
  // The tenant can no longer withdraw it themselves.
  assert.match(loc(await t(`/app/portal/move-out/notice/${n.id}/withdraw`, { method: 'POST', form: {} })), /already confirmed/);
  assert.match((await t('/app/portal')).text, /Confirmed by the office/);
  // Acknowledging twice is refused.
  assert.equal((await a(`/app/move_out_notices/${n.id}/acknowledge`, { method: 'POST', form: {} })).status, 400);
  // The lease page's deposit return link carries the move-out date and forwarding address.
  const leasePage = (await a(`/app/leases/${lease.id}`)).text;
  assert.match(leasePage, /forwarding_address=5\+Elm\+Ave/);
  assert.match(leasePage, new RegExp(`move_out_on=${day(45)}`));
  // Staff record a withdrawal: the lease goes back to active.
  await a(`/app/move_out_notices/${n.id}/withdraw`, { method: 'POST', form: {} });
  assert.equal(MO.get(n.id).status, 'withdrawn');
  assert.equal(db.prepare('SELECT status FROM leases WHERE id = ?').get(lease.id).status, 'active');
});

test('roles: a maintenance coordinator cannot acknowledge; other tenants cannot see notices', async () => {
  const n = MO.give(tenantU.user.id, lease.id, { move_out_on: day(20), forwarding_address: '7 Oak' });
  const staff = require('../lib/staff');
  const m = makeUser('Max');
  const rid = db.prepare("SELECT id FROM staff_roles WHERE key = 'maintenance_coordinator'").get().id;
  staff.assign(adm, m.user.id, { role_id: rid });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(m.user.id, P.id);
  const res = await client(srv.base, m.token)(`/app/move_out_notices/${n.id}/acknowledge`, { method: 'POST', form: {} });
  assert.ok([403, 404].includes(res.status), String(res.status));
  assert.equal(MO.get(n.id).status, 'received');
  assert.equal(R.get(R.accessFor(otherU.user), 'move_out_notices', n.id), null);
  assert.ok(R.get(R.accessFor(tenantU.user), 'move_out_notices', n.id));
  MO.withdraw(adm, n.id);
});
