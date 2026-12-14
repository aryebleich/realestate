'use strict';
// Legal entities: formation details, holding company (no loops), what the
// entity owns with its share, annual report reminders and "mark filed", the
// 1099 payer link for tax staff only, and who may open the page.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const E = require('../lib/entities');
const T = require('../lib/tax1099');

const { db } = store;
let srv; let admin; let adm; let ownerU; let outsider; let hold; let llc; let P1; let P2;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Eve'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  ownerU = makeUser('Olga');
  outsider = makeUser('Nobody');
  hold = R.create(adm, 'owners', { name: 'Granite Holdings LLC', entity_type: 'llc', formation_state: 'DE' });
  llc = R.create(adm, 'owners', { name: 'Birch Street LLC', entity_type: 'llc', email: 'birch@example.com', formation_state: 'OH', formed_on: '2019-03-04', registered_agent: 'Agent Co', annual_report_due_on: inDays(5), parent_owner_id: hold.id });
  db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, llc.id);
  R.grantRole(ownerU.user.id, 'owner');
  P1 = R.create(adm, 'properties', { name: 'Birch One', property_type: 'multifamily', address_line1: '1 Birch', city: 'Akron', state: 'OH' });
  P2 = R.create(adm, 'properties', { name: 'Birch Two', property_type: 'single_family', address_line1: '2 Birch', city: 'Akron', state: 'OH' });
  db.prepare('INSERT INTO property_ownerships (property_id, owner_id, ownership_pct) VALUES (?, ?, 100), (?, ?, 50)').run(P1.id, llc.id, P2.id, llc.id);
  const u1 = R.create(adm, 'units', { property_id: P1.id, unit_number: '1', status: 'occupied' });
  R.create(adm, 'units', { property_id: P1.id, unit_number: '2', status: 'vacant' });
  const u3 = R.create(adm, 'units', { property_id: P2.id, unit_number: 'A', status: 'occupied' });
  R.create(adm, 'leases', { unit_id: u1.id, status: 'active', start_date: '2026-01-01', end_date: '2027-12-31', rent_cents: 100000 });
  R.create(adm, 'leases', { unit_id: u3.id, status: 'active', start_date: '2026-01-01', end_date: '2027-12-31', rent_cents: 200000 });
});
test.after(() => srv.close());

test('the entity page: what it owns, its share, holding company, annual report', async () => {
  const page = (await client(srv.base, admin.token)(`/app/owners/${llc.id}`)).text;
  assert.match(page, /<h1>Birch Street LLC/);
  assert.match(page, /formed in OH/);
  assert.match(page, /part of <a href="\/app\/owners\/\d+">Granite Holdings LLC/);
  assert.match(page, /Birch One/);
  assert.match(page, /50%/);
  assert.match(page, /\$2,000/, 'its share: all of Birch One plus half of Birch Two');
  assert.match(page, /due in 5 days/);
  assert.match(page, /Mark filed/);
  const h = E.forEntity(llc.id, {});
  assert.equal(h.totals.rent_cents, 300000);
  assert.equal(h.totals.rent_share_cents, 200000);
  assert.equal(h.totals.units, 3);
  assert.match((await client(srv.base, admin.token)(`/app/owners/${hold.id}`)).text, /Owns entities/);
});

test('a holding company cannot own itself; mark filed moves the date a year on', async () => {
  assert.throws(() => R.update(adm, 'owners', hold.id, { parent_owner_id: llc.id }), /cannot own itself/);
  assert.throws(() => R.update(adm, 'owners', llc.id, { formation_state: 'oh' }), /two-letter state code/);
  const a = client(srv.base, admin.token);
  const due = E.getOwner(llc.id).annual_report_due_on;
  const res = await a(`/app/owners/${llc.id}/report-filed`, { method: 'POST', form: {} });
  assert.match(loc(res), /next one is due/);
  assert.equal(E.getOwner(llc.id).annual_report_due_on, `${Number(due.slice(0, 4)) + 1}${due.slice(4)}`);
  R.update(adm, 'owners', llc.id, { annual_report_due_on: inDays(5) });
});

test('annual report reminders go to admins once per stage', () => {
  R.update(adm, 'owners', hold.id, { annual_report_due_on: inDays(-3) });
  E.remindReports();
  E.remindReports();
  const notes = db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind = 'entity_report' ORDER BY id").all(admin.user.id).map((n) => n.title);
  assert.equal(notes.length, 2, 'one each, not repeated');
  assert.ok(notes.some((t) => /Birch Street LLC: annual report due in 5 days/.test(t)));
  assert.ok(notes.some((t) => /Granite Holdings LLC: annual report is overdue/.test(t)));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'entity_report'").get(ownerU.user.id).n, 0);
});

test('1099 payer link for tax staff; the owner sees their own page; strangers get nothing', async () => {
  const payer = T.savePayer({ name: 'Birch Street LLC', tin_type: 'ein', tin: '12-3456789', address_line1: '1 Birch', city: 'Akron', state: 'OH', zip: '44308' });
  const a = client(srv.base, admin.token);
  assert.match((await a(`/app/owners/${llc.id}`)).text, /1099 payer/);
  await a(`/app/owners/${llc.id}/tax-payer`, { method: 'POST', form: { tax_payer_id: String(payer.id) } });
  assert.equal(E.getOwner(llc.id).tax_payer_id, payer.id);
  assert.match((await a(`/app/owners/${llc.id}`)).text, /EIN ending 6789/);
  const own = (await client(srv.base, ownerU.token)(`/app/owners/${llc.id}`)).text;
  assert.match(own, /Birch One/);
  assert.doesNotMatch(own, /1099 payer/, 'owners do not handle 1099s');
  assert.equal((await client(srv.base, ownerU.token)(`/app/owners/${llc.id}/tax-payer`, { method: 'POST', form: { tax_payer_id: '' } })).status, 404);
  assert.equal(E.getOwner(llc.id).tax_payer_id, payer.id);
  assert.equal((await client(srv.base, outsider.token)(`/app/owners/${llc.id}`)).status, 404);
  const details = (await a(`/app/owners/${llc.id}?tab=details`)).text;
  assert.match(details, /Owner overview/);
  assert.match(details, /registered agent/i);
});
