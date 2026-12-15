'use strict';
// CSV import of properties and units: parsing, column matching (export names,
// field keys, extra fields), the preview that saves nothing, all-or-nothing
// import, updates by ID, duplicates, an export round trip, and access.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const CF = require('../lib/custom-fields');
const CI = require('../lib/csv-import');
const LE = require('../lib/list-export');

const { db } = store;
let srv; let admin; let adm; let agent;
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const count = (t, where = '1', ...p) => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).get(...p).n;

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Ivy'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  CF.saveDef({ resource: 'units', label: 'Heating', type: 'select', options: 'Gas\nElectric' }, admin.user.id);
  agent = makeUser('Al'); // leasing agent: views properties, cannot add them
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent') });
});
test.after(() => srv.close());

test('parses quoted cells, doubled quotes, line breaks, CRLF and a BOM', () => {
  assert.deepEqual(CI.parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"two\nlines",\r\n\r\n'), [['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', '']]);
  assert.throws(() => CI.parseCsv('a\n"open'), /never closed/);
});

test('properties: the preview saves nothing; the import adds every row', () => {
  const csv = 'Name,Type,Address,City,State,ZIP / postal code,Purchase price,Purchase date,Shoe size\n'
    + 'Birch Flats,Multifamily,10 Birch St,Akron,OH,44301,"$1,250,000.00",3/1/2021,9\n'
    + 'Cedar Court,single_family,11 Cedar St,Akron,OH,44302,320000,2022-06-15,\n';
  const before = count('properties');
  const p = CI.run(adm, 'properties', csv);
  assert.equal(p.errorCount, 0, JSON.stringify(p.rows));
  assert.equal(p.created, 2);
  assert.deepEqual(p.ignored, ['Shoe size']);
  assert.equal(count('properties'), before, 'preview saves nothing');
  const done = CI.run(adm, 'properties', csv, { commit: true });
  assert.ok(done.committed);
  const birch = db.prepare("SELECT * FROM properties WHERE name = 'Birch Flats'").get();
  assert.equal(birch.property_type, 'multifamily');
  assert.equal(birch.purchase_price_cents, 125000000);
  assert.equal(birch.purchase_date, '2021-03-01');
  // The same file again: every row is a duplicate, nothing changes.
  const again = CI.run(adm, 'properties', csv, { commit: true });
  assert.equal(again.committed, false);
  assert.match(again.rows[0].errors[0], /Already exists \(ID \d+\)/);
  assert.equal(count('properties'), before + 2);
});

test('units: property by name, extra fields, all or nothing on any bad row', () => {
  const good = 'Property,Unit #,Bedrooms,Bathrooms,Market rent,Status,Heating\n'
    + 'Birch Flats,101,2,1,"1,350.00",Vacant,Gas\nBirch Flats,102,1,1,1100,occupied,Electric\n';
  const bad = `${good}Birch Flats,103,two,1,1200,vacant,Gas\nBirch Flats,104,1,1,1200,vacant,Coal\nNowhere Plaza,1,1,1,900,vacant,\nBirch Flats,101,2,1,1300,vacant,\n`;
  const before = count('units');
  const r = CI.run(adm, 'units', bad, { commit: true });
  assert.equal(r.committed, false);
  assert.equal(count('units'), before, 'nothing saved when one row is wrong');
  const errs = Object.fromEntries(r.rows.map((x) => [x.line, x.errors.join(' | ')]));
  assert.equal(errs[2], ''); assert.equal(errs[3], '');
  assert.match(errs[4], /bedrooms/i);
  assert.match(errs[5], /Heating: choose one of/);
  assert.match(errs[6], /no property called "Nowhere Plaza"/);
  assert.match(errs[7], /twice in this file/);
  const ok = CI.run(adm, 'units', good, { commit: true });
  assert.ok(ok.committed);
  const u = db.prepare("SELECT u.* FROM units u JOIN properties p ON p.id = u.property_id WHERE p.name = 'Birch Flats' AND u.unit_number = '101'").get();
  assert.equal(u.market_rent_cents, 135000);
  assert.equal(R.present(adm, 'units', u).custom_fields.heating, 'Gas');
});

test('export, edit, import: rows with an ID update; blank cells keep values', () => {
  const pid = db.prepare("SELECT id FROM properties WHERE name = 'Birch Flats'").get().id;
  const exported = LE.exportCsv(adm, 'units', { property_id: pid }).csv;
  const rows = CI.parseCsv(exported);
  const head = rows[0];
  const iRent = head.indexOf('Market rent'); const iBeds = head.indexOf('Bedrooms'); const iNum = head.indexOf('Unit #');
  for (const r of rows.slice(1)) { if (r[iNum] === '101') r[iRent] = '1400.00'; r[iBeds] = ''; }
  const csv = rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n');
  const res = CI.run(adm, 'units', csv, { commit: true });
  assert.ok(res.committed, JSON.stringify(res.rows));
  assert.equal(res.updated, 2); assert.equal(res.created, 0);
  const u = db.prepare("SELECT * FROM units WHERE property_id = ? AND unit_number = '101'").get(pid);
  assert.equal(u.market_rent_cents, 140000);
  assert.equal(u.bedrooms, 2, 'blank cell kept the value');
  // A unit cannot move to another property by import.
  const other = db.prepare("SELECT id FROM properties WHERE name = 'Cedar Court'").get().id;
  const mv = CI.run(adm, 'units', `ID,Property ID,Unit #\n${u.id},${other},101\n`, { commit: true });
  assert.match(mv.rows[0].errors.join(), /cannot move to another property/);
});

test('the pages: upload, preview, import once; template; staff who cannot add records are refused', async () => {
  const a = client(srv.base, admin.token);
  assert.match((await a('/app/import?type=units')).text, /Import from a spreadsheet/);
  assert.match((await a('/app/units')).text, /href="\/app\/import\?type=units"/);
  const tpl = await a('/app/import/template.csv?type=units');
  assert.match(tpl.text.split('\r\n')[0], /^Property,Building,Floor plan,Unit #,Bedrooms/);
  assert.match(tpl.text, /Heating/);
  const before = count('properties');
  const pre = await a('/app/import', { method: 'POST', form: { type: 'properties', csv: 'Name,Address,City\nDogwood Lofts,1 Dogwood Ln,Kent\n' } });
  assert.equal(pre.status, 200);
  assert.match(pre.text, /Check before importing/);
  assert.match(pre.text, /<strong>1<\/strong> properties will be added/);
  assert.equal(count('properties'), before);
  const bid = pre.text.match(/\/app\/import\/(\d+)\/commit/)[1];
  const done = await a(`/app/import/${bid}/commit`, { method: 'POST', form: {} });
  assert.match(done.text, /Imported: 1 added/);
  assert.equal(count('properties'), before + 1);
  assert.match((await a(`/app/import/${bid}/commit`, { method: 'POST', form: {} })).text, /Imported: 1 added/, 'pressing again does not import twice');
  assert.equal(count('properties'), before + 1);
  assert.equal(db.prepare('SELECT csv_text FROM import_batches WHERE id = ?').get(bid).csv_text, '', 'the file is not kept after import');
  const badPre = await a('/app/import', { method: 'POST', form: { type: 'properties', csv: 'Name,City\nNo Address,Kent\n' } });
  assert.match(badPre.text, /1 row has problems/);
  assert.doesNotMatch(badPre.text, /\/commit/);
  assert.match((await a('/app/import', { method: 'POST', form: { type: 'properties', csv: 'Shoe,Hat\n1,2\n' } })).text, /None of the columns match/);

  // A leasing agent cannot add properties or units: no page, no import.
  const g = client(srv.base, agent.token);
  assert.equal((await g('/app/import')).status, 404);
  const posted = await g('/app/import', { method: 'POST', form: { type: 'properties', csv: 'Name,Address,City\nSneaky,1 X St,Kent\n' } });
  assert.notEqual(posted.status, 200);
  assert.equal(count('properties', "name = 'Sneaky'"), 0);
  // Another person's preview cannot be imported.
  const other = makeUser('Olive'); store.setUserRole(other.user.id, 'admin');
  const pre2 = await a('/app/import', { method: 'POST', form: { type: 'properties', csv: 'Name,Address,City\nElm Yard,2 Elm,Kent\n' } });
  const bid2 = pre2.text.match(/\/app\/import\/(\d+)\/commit/)[1];
  assert.equal((await client(srv.base, other.token)(`/app/import/${bid2}/commit`, { method: 'POST', form: {} })).status, 404);
  assert.equal(count('properties', "name = 'Elm Yard'"), 0);
});
