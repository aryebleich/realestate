'use strict';
// Move-in checklist: items read from records (signed, portal accounts, money,
// insurance, signed move-in inspection) and items staff record (keys, meters,
// utilities, welcome); "mark moved in"; the tenant's view in the portal;
// leasing staff only.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const MI = require('../lib/move-in');
const D = require('../lib/deposits');

const { db } = store;
let srv; let admin; let adm; let tenantU; let maintU; let P; let U; let lease;
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const item = (key) => MI.check(lease.id).items.find((i) => i.key === key);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Mia'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Welcome Commons', property_type: 'multifamily', address_line1: '5 Arrival Way', city: 'Utica', state: 'NY' });
  U = R.create(adm, 'units', { property_id: P.id, unit_number: '12', status: 'vacant' });
  lease = R.create(adm, 'leases', { unit_id: U.id, status: 'draft', start_date: day(3), end_date: day(368), rent_cents: 130000, deposit_cents: 130000 });
  tenantU = makeUser('Noa'); R.grantRole(tenantU.user.id, 'resident');
  const res = R.create(adm, 'residents', { first_name: 'Noa', last_name: 'Newcomer', email: 'noa@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenantU.user.id, res.id);
  R.addLeaseResident(adm, lease.id, { resident_id: res.id, role: 'primary' });
  maintU = makeUser('Mac');
  staff.assign(adm, maintU.user.id, { role_id: roleId('maintenance_coordinator') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maintU.user.id, P.id);
});
test.after(() => srv.close());

test('the checklist reads what is done from the records', async () => {
  let c = MI.check(lease.id);
  assert.equal(c.total, 9);
  assert.deepEqual(c.items.filter((i) => i.done).map((i) => i.key), ['portal']);
  assert.match(item('money').detail, /deposit of \$1,300\.00 is not billed/);
  assert.equal(MI.upcoming([P.id]).length, 1);

  // The tenant sees their part in the portal, without staff-only links.
  const t = client(srv.base, tenantU.token);
  const portal = (await t('/app/portal')).text;
  assert.match(portal, /Getting ready to move in/);
  assert.match(portal, /Add a policy/);
  assert.match(portal, /1 of 1 tenant has an account/);
  assert.doesNotMatch(portal, /Open the ledger|Send for e-signature/);

  // Signed, billed and paid, insured.
  R.update(adm, 'leases', lease.id, { status: 'active' });
  accounting.createCharge({ lease_id: lease.id, kind: 'deposit', amount_cents: 130000, due_date: day(3) });
  assert.match(item('money').detail, /\$1,300\.00 still due/);
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 130000, method: 'ach', received_on: day(0) });
  R.create(adm, 'insurance_policies', { lease_id: lease.id, carrier: 'Hearth Mutual', policy_number: 'HM-1', expires_on: day(370) });
  c = MI.check(lease.id);
  assert.deepEqual(['signed', 'portal', 'money', 'insurance'].map((k) => c.items.find((i) => i.key === k).done), [true, true, true, true]);
});

test('schedule the inspection, record keys and meters, then mark moved in', async () => {
  const c = client(srv.base, admin.token);
  const page = (await c(`/app/leases/${lease.id}/move-in`)).text;
  assert.match(page, /Schedule it for the start date/);
  assert.match(page, /needs attorney review/);
  assert.match((await c(`/app/leases/${lease.id}`)).text, /Move-in checklist/);
  await c(`/app/leases/${lease.id}/move-in/inspection`, { method: 'POST', form: {} });
  const insp = MI.moveInInspection(db.prepare('SELECT * FROM leases WHERE id = ?').get(lease.id));
  assert.equal(insp.scheduled_on, day(3));
  await c(`/app/leases/${lease.id}/move-in/inspection`, { method: 'POST', form: {} });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inspections WHERE unit_id = ? AND kind = 'move_in'").get(U.id).n, 1, 'not scheduled twice');
  // Completed but not signed: the tenant is asked to sign.
  R.update(adm, 'inspections', insp.id, { status: 'completed' });
  assert.equal(item('inspection').who, 'tenant');
  assert.match((await client(srv.base, tenantU.token)('/app/portal')).text, /Review and sign the report/);
  D.signReport(tenantU.user.id, insp.id, { signed_name: 'Noa Newcomer' });
  assert.equal(item('inspection').done, true);

  // Bad input is refused; good input saved.
  const badSave = await c(`/app/leases/${lease.id}/move-in`, { method: 'POST', form: { keys_count: 'two' } });
  assert.match(decodeURIComponent(badSave.headers.get('location')), /whole numbers/);
  await c(`/app/leases/${lease.id}/move-in`, { method: 'POST', form: { keys_count: '2', fobs_count: '1', mailbox_keys: '1', remotes_count: '', keys_handed_on: day(0), meter_read_on: day(0), electric_reading: '04512', water_reading: '1180', has_utilities_done: '1', has_welcome_done: '1', welcome_done: '1' } });
  assert.equal(item('keys').detail, `4 items on ${day(0)}`);
  assert.equal(item('meters').done, true);
  assert.equal(item('utilities').done, false);
  assert.equal(item('welcome').done, true);

  // Not everything done: refused unless "anyway".
  const early = await c(`/app/leases/${lease.id}/move-in/complete`, { method: 'POST', form: { moved_in_on: day(0) } });
  assert.match(decodeURIComponent(early.headers.get('location')), /utilities in the tenant’s name/);
  await c(`/app/leases/${lease.id}/move-in`, { method: 'POST', form: { has_utilities_done: '1', utilities_done: '1', has_welcome_done: '1', welcome_done: '1', utilities_notes: 'Electric and gas transferred' } });
  assert.equal(MI.check(lease.id).ready, true);
  const ok = await c(`/app/leases/${lease.id}/move-in/complete`, { method: 'POST', form: { moved_in_on: day(0) } });
  assert.equal(ok.headers.get('location'), `/app/leases/${lease.id}/move-in?done=moved_in`);
  assert.equal(db.prepare('SELECT status FROM units WHERE id = ?').get(U.id).status, 'occupied');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'moved_in'").get(tenantU.user.id));
  assert.equal(MI.upcoming([P.id]).length, 0);
  assert.doesNotMatch((await client(srv.base, tenantU.token)('/app/portal')).text, /Getting ready to move in/);
  assert.throws(() => MI.complete(lease.id, {}), /Already marked/);
  await c(`/app/leases/${lease.id}/move-in/reopen`, { method: 'POST', form: {} });
  assert.equal(MI.check(lease.id).movedIn, false);
});

test('"anyway" lets staff go ahead; only leasing staff can change it', async () => {
  const U2 = R.create(adm, 'units', { property_id: P.id, unit_number: '14', status: 'vacant' });
  const l2 = R.create(adm, 'leases', { unit_id: U2.id, status: 'draft', start_date: day(1), rent_cents: 100000 });
  assert.throws(() => MI.complete(l2.id, { anyway: true }), /must be signed/);
  R.update(adm, 'leases', l2.id, { status: 'active' });
  const out = MI.complete(l2.id, { moved_in_on: day(1), anyway: true }, admin.user.id);
  assert.ok(out.skipped.length >= 5);
  assert.equal(db.prepare('SELECT status FROM units WHERE id = ?').get(U2.id).status, 'vacant', 'occupied only once the date has come');
  const m = client(srv.base, maintU.token);
  assert.equal((await m(`/app/leases/${lease.id}/move-in`, { method: 'POST', form: { keys_count: '9' } })).status, 404);
  assert.equal((await m(`/app/leases/${lease.id}/move-in/complete`, { method: 'POST', form: { anyway: '1' } })).status, 404);
});
