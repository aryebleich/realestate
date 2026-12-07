'use strict';
// Property-management foundation: role and ownership scoping, validation,
// and the audit trail. Seven people, two properties:
//
//   managerA manages "Oak" (property A)      managerB manages "Pine" (property B)
//   owner    owns a share of Oak             resident leases Oak unit 101
//   neighbor leases Oak unit 102             vendor is assigned one Oak work order
//   outsider has an account but no roles

const test = require('node:test');
const assert = require('node:assert/strict');
const { store, startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const { verifyAuditChain } = require('../lib/audit');

let srv;
const who = {};
const ids = {};

async function call(person, method, path, json) {
  return client(srv.base, who[person].token)(path, { method, json });
}
const ok = (res, status = 200) => {
  assert.equal(res.status, status, `${res.status}: ${res.text}`);
  return res.json && res.json.data;
};

test.before(async () => {
  srv = await startServer();
  for (const name of ['admin', 'managerA', 'managerB', 'owner', 'resident', 'neighbor', 'vendor', 'outsider']) {
    who[name] = makeUser(name);
  }
  store.setUserRole(who.admin.user.id, 'admin');
  R.grantRole(who.managerA.user.id, 'property_manager');
  R.grantRole(who.managerB.user.id, 'property_manager');

  // Managers build their portfolios through the API.
  ids.A = ok(await call('managerA', 'POST', '/api/v1/properties', { name: 'Oak', address_line1: '1 Oak St', city: 'Austin', notes: 'gate code 1234' }), 201).id;
  ids.B = ok(await call('managerB', 'POST', '/api/v1/properties', { name: 'Pine', address_line1: '9 Pine Rd', city: 'Denver' }), 201).id;
  ids.u101 = ok(await call('managerA', 'POST', '/api/v1/units', { property_id: ids.A, unit_number: '101', market_rent_cents: 150000 }), 201).id;
  ids.u102 = ok(await call('managerA', 'POST', '/api/v1/units', { property_id: ids.A, unit_number: '102' }), 201).id;
  ids.uB1 = ok(await call('managerB', 'POST', '/api/v1/units', { property_id: ids.B, unit_number: 'B1' }), 201).id;

  // People are linked to accounts by (verified) email.
  ids.resident = ok(await call('managerA', 'POST', '/api/v1/residents', { first_name: 'Rita', last_name: 'Resident', email: who.resident.user.email }), 201).id;
  ids.neighbor = ok(await call('managerA', 'POST', '/api/v1/residents', { first_name: 'Ned', last_name: 'Neighbor', email: who.neighbor.user.email }), 201).id;
  ids.owner = ok(await call('managerA', 'POST', '/api/v1/owners', { name: 'Olive Owner LLC', entity_type: 'llc', email: who.owner.user.email }), 201).id;
  ids.vendor = ok(await call('managerA', 'POST', '/api/v1/vendors', { company_name: 'Fix-It Co', trade: 'plumbing', email: who.vendor.user.email }), 201).id;
  ok(await call('managerA', 'POST', `/api/v1/properties/${ids.A}/owners`, { owner_id: ids.owner, ownership_pct: 60 }), 201);

  ids.lease = ok(await call('managerA', 'POST', '/api/v1/leases', { unit_id: ids.u101, status: 'active', start_date: '2026-01-01', end_date: '2026-12-31', rent_cents: 150000, deposit_cents: 150000 }), 201).id;
  ids.lease2 = ok(await call('managerA', 'POST', '/api/v1/leases', { unit_id: ids.u102, status: 'active', start_date: '2026-02-01', rent_cents: 140000 }), 201).id;
  ok(await call('managerA', 'POST', `/api/v1/leases/${ids.lease}/residents`, { resident_id: ids.resident, role: 'primary' }), 201);
  ok(await call('managerA', 'POST', `/api/v1/leases/${ids.lease2}/residents`, { resident_id: ids.neighbor }), 201);
  ids.payment = ok(await call('managerA', 'POST', '/api/v1/payments', { lease_id: ids.lease, amount_cents: 150000, method: 'ach', received_on: '2026-03-01' }), 201).id;
  ids.payment2 = ok(await call('managerA', 'POST', '/api/v1/payments', { lease_id: ids.lease2, amount_cents: 140000, method: 'check', received_on: '2026-03-02' }), 201).id;
  ids.wo = ok(await call('managerA', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u101, title: 'Leaky faucet', vendor_id: ids.vendor }), 201).id;
  ids.wo2 = ok(await call('managerA', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u102, title: 'Broken blinds' }), 201).id;
  ids.woB = ok(await call('managerB', 'POST', '/api/v1/work_orders', { property_id: ids.B, title: 'Pine roof' }), 201).id;
});

test.after(() => srv.close());

const listIds = async (person, resource) => (await call(person, 'GET', `/api/v1/${resource}`)).json.data.map((r) => r.id);

test('emails linked people to accounts and granted their roles', async () => {
  for (const [person, role] of [['resident', 'resident'], ['owner', 'owner'], ['vendor', 'vendor']]) {
    const me = (await call(person, 'GET', '/api/v1/me')).json;
    assert.ok(me.roles.includes(role), `${person} has ${role}`);
  }
  assert.deepEqual((await call('outsider', 'GET', '/api/v1/me')).json.roles, []);
});

test('managers only see and change their own properties', async () => {
  assert.deepEqual(await listIds('managerA', 'properties'), [ids.A]);
  assert.deepEqual(await listIds('managerB', 'properties'), [ids.B]);
  assert.equal((await call('managerA', 'GET', `/api/v1/properties/${ids.B}`)).status, 404);
  assert.equal((await call('managerA', 'PATCH', `/api/v1/properties/${ids.B}`, { name: 'Hijacked' })).status, 404);
  assert.equal((await call('managerA', 'DELETE', `/api/v1/work_orders/${ids.woB}`)).status, 404);
  assert.ok(!(await listIds('managerA', 'units')).includes(ids.uB1));
  assert.ok(!(await listIds('managerA', 'work_orders')).includes(ids.woB));

  // ...nor create records inside someone else's property
  const sneaky = await call('managerA', 'POST', '/api/v1/units', { property_id: ids.B, unit_number: 'X' });
  assert.equal(sneaky.status, 400);
  const lease = await call('managerA', 'POST', '/api/v1/leases', { unit_id: ids.uB1, start_date: '2026-01-01', rent_cents: 1 });
  assert.equal(lease.status, 400);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM units WHERE property_id = ?').get(ids.B).n, 1);
});

test('admins see everything', async () => {
  const props = await listIds('admin', 'properties');
  assert.ok(props.includes(ids.A) && props.includes(ids.B));
});

test('owners can read their property and its money, but change nothing', async () => {
  assert.deepEqual(await listIds('owner', 'properties'), [ids.A]);
  assert.deepEqual((await listIds('owner', 'payments')).sort(), [ids.payment, ids.payment2].sort());
  assert.equal((await call('owner', 'PATCH', `/api/v1/properties/${ids.A}`, { name: 'Mine now' })).status, 403);
  assert.equal((await call('owner', 'POST', '/api/v1/payments', { lease_id: ids.lease, amount_cents: 1, method: 'cash', received_on: '2026-03-03' })).status, 403);
  assert.equal((await call('owner', 'GET', `/api/v1/properties/${ids.B}`)).status, 404);
  assert.equal((await call('owner', 'GET', `/api/v1/leases/${ids.lease}/audit`)).status, 404, 'audit history is for managers');
  assert.deepEqual(await listIds('owner', 'residents'), [], 'owners do not get resident contact details');
});

test('residents see only their own lease, unit and payments', async () => {
  assert.deepEqual(await listIds('resident', 'leases'), [ids.lease]);
  assert.deepEqual(await listIds('resident', 'payments'), [ids.payment]);
  assert.deepEqual(await listIds('resident', 'units'), [ids.u101]);
  assert.deepEqual(await listIds('resident', 'residents'), [ids.resident]);
  assert.equal((await call('resident', 'GET', `/api/v1/leases/${ids.lease2}`)).status, 404);
  assert.equal((await call('resident', 'GET', `/api/v1/payments/${ids.payment2}`)).status, 404);
  assert.deepEqual(await listIds('resident', 'work_orders'), [], 'not the manager-created jobs');

  const prop = ok(await call('resident', 'GET', `/api/v1/properties/${ids.A}`));
  assert.equal(prop.name, 'Oak');
  assert.equal(prop.notes, undefined, 'internal notes are hidden from residents');
  assert.equal(ok(await call('managerA', 'GET', `/api/v1/properties/${ids.A}`)).notes, 'gate code 1234');

  // co-residents on another lease stay invisible
  const people = ok(await call('resident', 'GET', `/api/v1/leases/${ids.lease}/residents`));
  assert.deepEqual(people.map((p) => p.id), [ids.resident]);
  assert.equal((await call('resident', 'GET', `/api/v1/leases/${ids.lease2}/residents`)).status, 404);
});

test('residents can report problems only for their own unit', async () => {
  const mine = await call('resident', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u101, title: 'No hot water', priority: 'high' });
  const wo = ok(mine, 201);
  assert.equal(wo.status, 'new');
  assert.deepEqual(await listIds('resident', 'work_orders'), [wo.id]);

  const other = await call('resident', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u102, title: 'Spam' });
  assert.equal(other.status, 400);
  const pushy = await call('resident', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u101, title: 'x', vendor_id: ids.vendor, status: 'completed' });
  assert.equal(pushy.status, 400);
  assert.match(pushy.text, /vendor_id: is not a field you can set/);
  assert.equal((await call('resident', 'PATCH', `/api/v1/work_orders/${wo.id}`, { title: 'edited' })).status, 403);
});

test('vendors see only their assigned jobs and can only move the status', async () => {
  assert.deepEqual(await listIds('vendor', 'work_orders'), [ids.wo]);
  assert.equal((await call('vendor', 'GET', `/api/v1/work_orders/${ids.wo2}`)).status, 404);
  assert.deepEqual(await listIds('vendor', 'leases'), []);
  assert.deepEqual(await listIds('vendor', 'payments'), []);
  assert.deepEqual(await listIds('vendor', 'vendors'), [ids.vendor]);

  const started = ok(await call('vendor', 'PATCH', `/api/v1/work_orders/${ids.wo}`, { status: 'in_progress' }));
  assert.equal(started.status, 'in_progress');
  const done = ok(await call('vendor', 'PATCH', `/api/v1/work_orders/${ids.wo}`, { status: 'completed' }));
  assert.ok(done.completed_at, 'completion time recorded');
  assert.equal((await call('vendor', 'PATCH', `/api/v1/work_orders/${ids.wo}`, { title: 'renamed' })).status, 400);
  assert.equal((await call('vendor', 'PATCH', `/api/v1/work_orders/${ids.wo}`, { status: 'cancelled' })).status, 400);
});

test('people with no role see nothing', async () => {
  for (const resource of Object.keys(R.RESOURCES)) {
    const res = await call('outsider', 'GET', `/api/v1/${resource}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.total, 0, resource);
  }
  assert.equal((await call('outsider', 'POST', '/api/v1/properties', { name: 'x', address_line1: 'x', city: 'x' })).status, 403);
  assert.equal((await client(srv.base)('/api/v1/properties')).status, 401);
});

test('the workspace pages follow the same rules', async () => {
  const asA = client(srv.base, who.managerA.token);
  const page = await asA('/app/properties');
  assert.equal(page.status, 200);
  assert.match(page.text, /Oak/);
  assert.doesNotMatch(page.text, /Pine/);
  assert.equal((await asA(`/app/properties/${ids.B}`)).status, 404);
  assert.equal((await client(srv.base, who.resident.token)(`/app/leases/${ids.lease2}`)).status, 404);
  assert.equal((await client(srv.base)('/app')).status, 303);

  // form posts use dollars
  const created = await asA('/app/payments', { method: 'POST', form: { lease_id: String(ids.lease), amount_cents: '1,234.56', method: 'check', received_on: '2026-04-01' } });
  assert.equal(created.status, 303);
  const pid = Number(created.headers.get('location').match(/payments\/(\d+)/)[1]);
  assert.equal(store.db.prepare('SELECT amount_cents FROM payments WHERE id = ?').get(pid).amount_cents, 123456);
});

test('input is validated on the server', async () => {
  const bad = async (body) => (await call('managerA', 'POST', '/api/v1/leases', body)).json.details.join(' ');
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-02-30', rent_cents: 100 }), /start date: must be a date/);
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-02-01', rent_cents: 12.5 }), /must be integer cents/);
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-02-01', rent_cents: -5 }), /must be at least/);
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-05-01', end_date: '2026-04-01', rent_cents: 5 }), /end date: must be on or after/);
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-02-01', rent_cents: 5, is_admin: true }), /is_admin: is not a field you can set/);
  assert.match(await bad({ unit_id: ids.u102, start_date: '2026-02-01', rent_cents: 5, status: 'whatever' }), /status: must be one of/);
  assert.match(await bad({}), /unit: is required.*start date: is required/);

  const form = await client(srv.base, who.managerA.token)('/api/v1/leases', { method: 'POST', form: { unit_id: '1' } });
  assert.equal(form.status, 415);
  const tooMuch = await call('managerA', 'POST', `/api/v1/properties/${ids.A}/owners`, { owner_id: ids.owner, ownership_pct: 101 });
  assert.equal(tooMuch.status, 400);
  const unit = await call('managerA', 'PATCH', `/api/v1/units/${ids.u101}`, { property_id: ids.B });
  assert.match(unit.text, /property_id: is not a field you can set/, 'records cannot be moved between properties');
});

test('money and lease changes leave an append-only, hash-chained audit trail', async () => {
  ok(await call('managerA', 'PATCH', `/api/v1/leases/${ids.lease}`, { rent_cents: 155000 }));
  ok(await call('managerA', 'PATCH', `/api/v1/payments/${ids.payment}`, { status: 'voided', memo: 'entered twice' }));

  const trail = ok(await call('managerA', 'GET', `/api/v1/leases/${ids.lease}/audit`));
  const rentChange = trail.find((a) => a.action === 'update');
  assert.equal(JSON.parse(rentChange.before_json).rent_cents, 150000);
  assert.equal(JSON.parse(rentChange.after_json).rent_cents, 155000);
  assert.equal(rentChange.actor, who.managerA.user.display_name);
  assert.ok(trail.some((a) => a.action === 'create'));

  const payTrail = ok(await call('managerA', 'GET', `/api/v1/payments/${ids.payment}/audit`));
  assert.equal(JSON.parse(payTrail[0].after_json).status, 'voided');

  // lease membership and ownership changes are audited too
  const entities = store.db.prepare('SELECT DISTINCT entity_type FROM audit_log').all().map((r) => r.entity_type);
  for (const t of ['leases', 'payments', 'lease_residents', 'property_ownerships']) assert.ok(entities.includes(t), t);
  // every audited write by managerA is attributed to them
  const unattributed = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_type IN ('leases', 'payments') AND actor_user_id IS NULL").get().n;
  assert.equal(unattributed, 0);

  // payments are never deleted, and the log cannot be edited
  assert.equal((await call('managerA', 'DELETE', `/api/v1/payments/${ids.payment}`)).status, 403);
  assert.throws(() => store.db.prepare('DELETE FROM payments WHERE id = ?').run(ids.payment), /void them instead/);
  assert.throws(() => store.db.exec('UPDATE audit_log SET actor_user_id = NULL'), /append-only/);
  assert.throws(() => store.db.exec('DELETE FROM audit_log'), /append-only/);
  assert.deepEqual({ ...verifyAuditChain(store.db), checked: 0 }, { ok: true, checked: 0, brokenAt: null });
});

test('only draft leases can be deleted', async () => {
  assert.equal((await call('managerA', 'DELETE', `/api/v1/leases/${ids.lease}`)).status, 403);
  const draft = ok(await call('managerA', 'POST', '/api/v1/leases', { unit_id: ids.u102, start_date: '2027-01-01', rent_cents: 100 }), 201);
  assert.equal(draft.status, 'draft');
  assert.equal((await call('managerA', 'DELETE', `/api/v1/leases/${draft.id}`)).status, 204);
});

test('dollar amounts convert to cents exactly', () => {
  assert.equal(R.dollarsToCents('1,234.56'), 123456);
  assert.equal(R.dollarsToCents('$0.1'), 10);
  assert.equal(R.dollarsToCents('19.99'), 1999);
  assert.equal(R.dollarsToCents('1500'), 150000);
  assert.ok(Number.isNaN(R.dollarsToCents('12.345')));
  assert.ok(Number.isNaN(R.dollarsToCents('abc')));
});

test('the API describes itself', async () => {
  const schema = (await call('outsider', 'GET', '/api/v1')).json;
  const leases = schema.resources.find((r) => r.resource === 'leases');
  assert.equal(leases.audited, true);
  assert.deepEqual(leases.fields.find((x) => x.name === 'rent_cents'), { name: 'rent_cents', type: 'money', required: true, unit: 'cents' });
});
