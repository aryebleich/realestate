'use strict';
// Custom fields: definitions, typed values through the API and the forms,
// required and private fields, archiving, and access.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const CF = require('../lib/custom-fields');

let srv;
let admin;
let adm;
let go;
const F = {};
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Cf Admin');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  go = client(srv.base, admin.token);
});
test.after(() => srv.close());

test('values are checked and stored by type', () => {
  assert.equal(CF.keyFrom('Parking spaces!'), 'parking_spaces');
  assert.equal(CF.keyFrom('3 phase power'), 'f_3_phase_power');
  const d = (type, options = []) => ({ label: 'X', type, options });
  assert.equal(CF.coerce(d('money'), '$1,250.50'), '125050');
  assert.equal(CF.coerce(d('number'), '1,200'), '1200');
  assert.equal(CF.coerce(d('checkbox'), 'on'), '1');
  assert.equal(CF.coerce(d('text'), '   '), null, 'blank clears');
  assert.equal(CF.coerce(d('select', ['Gas', 'Electric']), 'Gas'), 'Gas');
  assert.throws(() => CF.coerce(d('select', ['Gas']), 'Coal'), /choose one of: Gas/);
  assert.throws(() => CF.coerce(d('date'), '2026-02-30'), /YYYY-MM-DD/);
  assert.throws(() => CF.coerce(d('url'), 'javascript:alert(1)'), /http/);
  assert.throws(() => CF.coerce(d('number'), 'lots'), /number/);
});

test('admins define fields; built-in names, duplicates and empty choice lists are refused', () => {
  F.parking = CF.saveDef({ resource: 'properties', label: 'Parking spaces', type: 'number' }, admin.user.id);
  F.heat = CF.saveDef({ resource: 'properties', label: 'Heating', type: 'select', options: 'Gas\nElectric\nGas', required: '1' }, admin.user.id);
  F.tax = CF.saveDef({ resource: 'properties', label: 'Tax parcel fee', type: 'money' }, admin.user.id);
  F.roof = CF.saveDef({ resource: 'properties', label: 'New roof', type: 'checkbox' }, admin.user.id);
  assert.deepEqual(CF.getDef(F.heat).options, ['Gas', 'Electric'], 'duplicate choices are dropped');
  assert.throws(() => CF.saveDef({ resource: 'properties', label: 'Name', type: 'text' }, admin.user.id), /built-in/);
  assert.throws(() => CF.saveDef({ resource: 'properties', label: 'Parking Spaces', type: 'text' }, admin.user.id), /already a field/);
  assert.throws(() => CF.saveDef({ resource: 'properties', label: 'Kind', type: 'select', options: '' }, admin.user.id), /at least one choice/);
  assert.throws(() => CF.saveDef({ resource: 'payments', label: 'Nope', type: 'text' }, admin.user.id), /can be added to/);
  CF.move(F.tax, 'up');
  assert.deepEqual(CF.defsFor('properties').map((d) => d.key), ['parking_spaces', 'tax_parcel_fee', 'heating', 'new_roof']);
});

test('the API reads and writes custom fields with the record, all or nothing', async () => {
  const bad = await go('/api/v1/properties', { method: 'POST', json: { name: 'Elm', address_line1: '1 Elm', city: 'Austin', custom_fields: { parking_spaces: 'many', heating: 'Gas' } } });
  assert.equal(bad.status, 400);
  assert.match(JSON.stringify(bad.json), /Parking spaces: enter a number/);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM properties WHERE name = 'Elm'").get().n, 0, 'nothing is created');
  const missing = await go('/api/v1/properties', { method: 'POST', json: { name: 'Elm', address_line1: '1 Elm', city: 'Austin' } });
  assert.equal(missing.status, 400);
  assert.match(JSON.stringify(missing.json), /Heating: required/);
  const unknown = await go('/api/v1/properties', { method: 'POST', json: { name: 'Elm', address_line1: '1 Elm', city: 'Austin', custom_fields: { heating: 'Gas', color: 'red' } } });
  assert.match(JSON.stringify(unknown.json), /no such custom field/);

  const made = await go('/api/v1/properties', { method: 'POST', json: { name: 'Elm', address_line1: '1 Elm', city: 'Austin', custom_fields: { parking_spaces: '12', heating: 'Gas', tax_parcel_fee: '99.95', new_roof: true } } });
  assert.equal(made.status, 201);
  assert.deepEqual(made.json.data.custom_fields, { parking_spaces: 12, tax_parcel_fee: 9995, heating: 'Gas', new_roof: true });
  F.pid = made.json.data.id;
  const patched = await go(`/api/v1/properties/${F.pid}`, { method: 'PATCH', json: { custom_fields: { parking_spaces: null, heating: 'Electric' } } });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.custom_fields.parking_spaces, null, 'null clears a value');
  assert.equal(patched.json.data.custom_fields.heating, 'Electric');
  assert.equal((await go(`/api/v1/properties/${F.pid}`, { method: 'PATCH', json: { custom_fields: { heating: '' } } })).status, 400, 'a required field cannot be cleared');
  assert.equal((await go('/api/v1/payments?per_page=1')).status, 200);
  assert.ok(store.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'custom_field_values'").get(), 'changes are audited');
});

test('forms show and save custom fields; unchecked boxes save as no', async () => {
  const form = await go('/app/properties/new');
  assert.match(form.text, /name="cf_heating"/);
  assert.match(form.text, /More details/);
  const res = await go('/app/properties', { method: 'POST', form: { name: 'Ash', address_line1: '2 Ash', city: 'Boise', property_type: 'multifamily', cf_heating: 'Electric', cf_tax_parcel_fee: '10', cf_new_roof__present: '1', cf_new_roof: '1' } });
  assert.equal(res.status, 303);
  const pid = Number(res.headers.get('location').match(/properties\/(\d+)/)[1]);
  assert.equal(CF.valuesFor('properties', pid).new_roof, true);
  const err = await go(`/app/properties/${pid}`, { method: 'POST', form: { name: 'Ash', address_line1: '2 Ash', city: 'Boise', property_type: 'multifamily', cf_heating: 'Coal', cf_new_roof__present: '1' } });
  assert.equal(err.status, 400);
  assert.match(err.text, /Heating: choose one of/);
  await go(`/app/properties/${pid}`, { method: 'POST', form: { name: 'Ash', address_line1: '2 Ash', city: 'Boise', property_type: 'multifamily', cf_heating: 'Gas', cf_new_roof__present: '1' } });
  assert.equal(CF.valuesFor('properties', pid).new_roof, false, 'unchecked box is saved as no');
  const page = await go(`/app/properties/${pid}?tab=details`);
  assert.match(page.text, /Tax parcel fee<\/dt><dd>\$10\.00/);
});

test('settings page: admins and settings editors only; archive keeps values', async () => {
  assert.equal((await go('/app/settings/custom-fields?type=properties')).status, 200);
  const add = await go('/app/settings/custom-fields', { method: 'POST', form: { resource: 'units', label: 'View', type: 'select', options: 'Ocean\nCity' } });
  assert.match(add.headers.get('location'), /type=units&saved=1/);
  const dup = await go('/app/settings/custom-fields', { method: 'POST', form: { resource: 'units', label: 'View', type: 'text' } });
  assert.match(dup.headers.get('location'), /error=/);
  const agent = makeUser('Lea');
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  assert.equal((await client(srv.base, agent.token)('/app/settings/custom-fields')).status, 404);
  assert.equal((await client(srv.base, agent.token)('/app/settings/custom-fields', { method: 'POST', form: { resource: 'units', label: 'Sneaky', type: 'text' } })).status, 404);

  await go(`/app/settings/custom-fields/${F.parking}/archive`, { method: 'POST', form: {} });
  assert.ok(!('parking_spaces' in CF.valuesFor('properties', F.pid)), 'archived fields leave pages and the API');
  CF.write('properties', F.pid, [{ def: CF.getDef(F.parking), value: '7' }], admin.user.id);
  await go(`/app/settings/custom-fields/${F.parking}/restore`, { method: 'POST', form: {} });
  assert.equal(CF.valuesFor('properties', F.pid).parking_spaces, 7, 'values come back on restore');
});

test('private fields are hidden where private details are; deleting a record removes its values', () => {
  const ssn = CF.saveDef({ resource: 'residents', label: 'Emergency notes', type: 'long_text', is_private: '1' }, admin.user.id);
  CF.saveDef({ resource: 'residents', label: 'Preferred language', type: 'text' }, admin.user.id);
  const r = R.create(adm, 'residents', { first_name: 'Ida', last_name: 'Ng', email: 'ida@example.com', custom_fields: { emergency_notes: 'Call sister', preferred_language: 'Spanish' } });
  assert.equal(R.present(adm, 'residents', r).custom_fields.emergency_notes, 'Call sister');
  const vendorUser = makeUser('Vince');
  R.grantRole(vendorUser.user.id, 'vendor');
  const vax = R.accessFor(vendorUser.user);
  const shown = R.present(vax, 'residents', r).custom_fields;
  assert.ok(!('emergency_notes' in shown), 'private field hidden');
  assert.equal(shown.preferred_language, 'Spanish');
  assert.ok(ssn);
  R.remove(adm, 'residents', r.id);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_values WHERE record_id = ? AND field_id = ?').get(r.id, ssn).n, 0);
});
