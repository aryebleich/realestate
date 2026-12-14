'use strict';
// Custom fields in lists: chosen columns, choice and yes / no filters, search
// over their text (in lists and the global search), CSV export with the same
// filters, and private fields kept from people who may not see them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const CF = require('../lib/custom-fields');
const LE = require('../lib/list-export');

const { db } = store;
let srv; let admin; let adm; let maint; let tenant; let A; let B; let C;
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Lisa'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  CF.saveDef({ resource: 'units', label: 'Heating', type: 'select', options: 'Gas\nElectric\nOil', in_list: '1' }, admin.user.id);
  CF.saveDef({ resource: 'units', label: 'Pets allowed', type: 'checkbox', in_list: 'on' }, admin.user.id);
  CF.saveDef({ resource: 'units', label: 'Lockbox code', type: 'text', is_private: '1', in_list: '1' }, admin.user.id);
  CF.saveDef({ resource: 'units', label: 'Key tag', type: 'text' }, admin.user.id);
  const P = R.create(adm, 'properties', { name: 'Field House', address_line1: '1 Field Rd', city: 'Kent', state: 'OH' });
  A = R.create(adm, 'units', { property_id: P.id, unit_number: 'A1', custom_fields: { heating: 'Gas', pets_allowed: true, lockbox_code: 'ZEBRA-4471', key_tag: 'Blue tag 17' } });
  B = R.create(adm, 'units', { property_id: P.id, unit_number: 'B2', custom_fields: { heating: 'Electric', pets_allowed: false } });
  C = R.create(adm, 'units', { property_id: P.id, unit_number: 'C3' });
  // A maintenance coordinator: views properties and units, private unit details hidden.
  maint = makeUser('Mo');
  staff.assign(adm, maint.user.id, { role_id: roleId('maintenance_coordinator') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maint.user.id, P.id);
  // A resident of unit A: reads the unit, never its private details.
  tenant = makeUser('Tess');
  R.grantRole(tenant.user.id, 'resident');
  const res = R.create(adm, 'residents', { first_name: 'Tess', last_name: 'Renter', email: 'tess@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, res.id);
  const lease = R.create(adm, 'leases', { unit_id: A.id, status: 'active', start_date: '2026-01-01', end_date: '2027-12-31', rent_cents: 120000 });
  R.addLeaseResident(adm, lease.id, { resident_id: res.id, role: 'primary' });
});
test.after(() => srv.close());

const ids = (r) => r.data.map((x) => x.id).sort((a, b) => a - b);

test('filters by choice and yes / no; search reaches custom field text', () => {
  assert.deepEqual(ids(R.list(adm, 'units', { cf_heating: 'Gas' })), [A.id]);
  assert.deepEqual(ids(R.list(adm, 'units', { cf_pets_allowed: '1' })), [A.id]);
  assert.deepEqual(ids(R.list(adm, 'units', { cf_pets_allowed: '0' })).filter((x) => [A.id, B.id, C.id].includes(x)), [B.id, C.id], 'not set counts as no');
  assert.deepEqual(ids(R.list(adm, 'units', { cf_key_tag: 'blue' })), [A.id], 'text filters match part of the value');
  assert.deepEqual(ids(R.list(adm, 'units', { q: 'Blue tag' })), [A.id]);
  assert.deepEqual(ids(R.list(adm, 'units', { q: 'A1' })), [A.id], 'built-in fields still searched');
  assert.throws(() => R.list(adm, 'units', { cf_heating: 'Coal' }), /choose one of/);
});

test('private custom fields: no column, no filter, no search and no export for people who may not see them', () => {
  const ax = R.accessFor(store.getUser(tenant.user.id));
  assert.deepEqual(ids(R.list(ax, 'units', {})), [A.id], 'the resident sees their unit');
  assert.deepEqual(ids(R.list(ax, 'units', { q: 'ZEBRA' })), []);
  assert.deepEqual(ids(R.list(adm, 'units', { q: 'ZEBRA' })), [A.id]);
  assert.deepEqual(ids(R.list(ax, 'units', { cf_lockbox_code: 'NOPE' })), [A.id], 'a filter on a hidden field is ignored');
  assert.deepEqual(ids(R.list(ax, 'units', { q: 'Blue tag' })), [A.id], 'fields that are not private are searched');
  assert.doesNotMatch(LE.exportCsv(ax, 'units', {}).csv, /Lockbox|ZEBRA/);
  assert.match(LE.exportCsv(adm, 'units', {}).csv, /Lockbox code/);
});

test('the list page shows chosen columns and filters; the CSV follows the same filters', async () => {
  const a = client(srv.base, admin.token);
  const page = (await a('/app/units')).text;
  assert.match(page, /<th scope="col" class="">Heating<\/th>/);
  assert.match(page, /<th scope="col" class="">Pets allowed<\/th>/);
  assert.match(page, /ZEBRA-4471/);
  assert.doesNotMatch(page, />Key tag</, 'only fields marked for the list become columns');
  assert.match(page, /name="cf_heating"/);
  assert.match(page, /name="cf_pets_allowed"/);
  assert.match(page, /href="\/app\/units\/export.csv"/);
  const filtered = (await a('/app/units?cf_heating=Electric')).text;
  assert.match(filtered, />B2</);
  assert.doesNotMatch(filtered, />A1</);
  assert.match(filtered, /href="\/app\/units\/export.csv\?cf_heating=Electric"/);
  assert.match((await a('/app/units?cf_heating=Coal')).text, /choose one of/);

  const res = await a('/app/units/export.csv?cf_heating=Gas');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const lines = res.text.trim().split('\r\n');
  assert.equal(lines.length, 2, 'header and one unit');
  const head = lines[0].split(',');
  for (const h of ['ID', 'Property', 'Property ID', 'Unit #', 'Market rent', 'Heating', 'Pets allowed', 'Lockbox code', 'Key tag']) assert.ok(head.includes(h), h);
  const row = lines[1].split(',');
  assert.equal(row[head.indexOf('Unit #')], 'A1');
  assert.equal(row[head.indexOf('Property')], 'Field House');
  assert.equal(row[head.indexOf('Heating')], 'Gas');
  assert.equal(row[head.indexOf('Pets allowed')], 'Yes');
  assert.equal((await a('/app/units/export.csv?cf_heating=Coal')).status, 400);

  const m = client(srv.base, maint.token);
  assert.match((await m('/app/units')).text, /ZEBRA-4471/, 'staff whose role covers units see private fields');
  const t = client(srv.base, tenant.token);
  const tp = await t('/app/units');
  assert.equal(tp.status, 200);
  assert.doesNotMatch(tp.text, /Lockbox|ZEBRA/);
  assert.match(tp.text, /<th scope="col" class="">Heating<\/th>/);
  const te = await t('/app/units/export.csv');
  assert.equal(te.status, 200);
  assert.match(te.text, /A1/);
  assert.doesNotMatch(te.text, /Lockbox|ZEBRA/);
});

test('settings: the list column choice is saved', async () => {
  const d = CF.defsFor('units').find((x) => x.key === 'key_tag');
  const a = client(srv.base, admin.token);
  await a(`/app/settings/custom-fields/${d.id}`, { method: 'POST', form: { label: 'Key tag', in_list: '1' } });
  assert.equal(CF.getDef(d.id).in_list, true);
  assert.match((await a('/app/settings/custom-fields?type=units')).text, /list column/);
  assert.match((await a('/app/units')).text, /Blue tag 17/);
});

test('export keeps owner\'s financials out for staff without them, and works for any list', () => {
  const P = R.create(adm, 'properties', { name: 'Money Hall', address_line1: '2 Field Rd', city: 'Kent', state: 'OH', purchase_price_cents: 30000000 });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maint.user.id, P.id);
  const ax = R.accessFor(store.getUser(maint.user.id));
  assert.match(LE.exportCsv(adm, 'properties', { q: 'Money' }).csv, /Purchase price[\s\S]*300000\.00/);
  const mine = LE.exportCsv(ax, 'properties', { q: 'Money' }).csv;
  assert.match(mine, /Money Hall/);
  assert.doesNotMatch(mine, /Purchase price|300000/);
  assert.match(LE.exportCsv(adm, 'loans', {}).csv, /^ID,Property,Property ID,Lender/);
});
