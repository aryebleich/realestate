'use strict';
// Property tax by year and the owner's insurance policies: the old single
// fields moved into first records without losing data and kept in step both
// ways, installments marked paid, policies renewed, reminders, and owner's
// financials hidden from staff whose role leaves them out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require('../lib/migrate');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const PC = require('../lib/property-costs');

const { db } = store;
let srv; let admin; let adm; let ownerU; let pmU; let leasingU; let P; let P2;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const fields = (id) => ({ ...db.prepare(`SELECT property_tax_annual_cents AS tax, property_tax_due_on AS due, insurance_carrier AS carrier,
  insurance_policy_number AS num, insurance_premium_annual_cents AS premium, insurance_renews_on AS renews FROM properties WHERE id = ?`).get(id) });
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Tia'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Tax Court', property_type: 'multifamily', address_line1: '5 Levy St', city: 'Columbus', state: 'OH' });
  P2 = R.create(adm, 'properties', { name: 'Typed Fields', property_type: 'single_family', address_line1: '6 Levy St', city: 'Columbus', state: 'OH',
    property_tax_annual_cents: 480000, property_tax_due_on: inDays(40), insurance_carrier: 'Buckeye Mutual', insurance_policy_number: 'BM-1', insurance_premium_annual_cents: 210000, insurance_renews_on: inDays(200) });
  ownerU = makeUser('Opal');
  const o = R.create(adm, 'owners', { name: 'Tax Court LLC', entity_type: 'llc' });
  db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, o.id);
  R.grantRole(ownerU.user.id, 'owner');
  db.prepare('INSERT INTO property_ownerships (property_id, owner_id, ownership_pct) VALUES (?, ?, 100)').run(P.id, o.id);
  pmU = makeUser('Pam'); // property manager role: no owner's financials
  staff.assign(adm, pmU.user.id, { role_id: roleId('property_manager') });
  leasingU = makeUser('Leo');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?), (?, ?)').run(pmU.user.id, P.id, leasingU.user.id, P.id);
});
test.after(() => srv.close());

test('the single tax and insurance fields move into first records when the database is upgraded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-costs-'));
  const d = new DatabaseSync(path.join(dir, 'x.db'));
  d.exec('PRAGMA foreign_keys = ON');
  migrate(d, { dataDir: dir });
  d.exec('DROP TABLE property_taxes; DROP TABLE property_policies; DELETE FROM schema_migrations WHERE version = 31');
  d.prepare(`INSERT INTO properties (name, address_line1, city, property_tax_annual_cents, property_tax_due_on, insurance_carrier, insurance_policy_number, insurance_premium_annual_cents, insurance_renews_on)
    VALUES ('Both', '1 A St', 'Dayton', 360000, '2027-02-15', 'Acme Insurance', 'P-77', 150000, '2027-05-01'),
           ('Neither', '2 A St', 'Dayton', NULL, NULL, NULL, NULL, NULL, NULL),
           ('Tax only', '3 A St', 'Dayton', 90000, NULL, '  ', NULL, NULL, NULL)`).run();
  assert.deepEqual(migrate(d, { dataDir: dir }), ['031_property_tax_insurance.js']);
  const taxes = d.prepare('SELECT p.name, t.tax_year, t.bill_cents, t.first_amount_cents, t.first_due_on FROM property_taxes t JOIN properties p ON p.id = t.property_id ORDER BY t.id').all().map((r) => ({ ...r }));
  assert.deepEqual(taxes, [
    { name: 'Both', tax_year: 2027, bill_cents: 360000, first_amount_cents: 360000, first_due_on: '2027-02-15' },
    { name: 'Tax only', tax_year: Number(new Date().toISOString().slice(0, 4)), bill_cents: 90000, first_amount_cents: null, first_due_on: null },
  ]);
  const pols = d.prepare('SELECT p.name, x.carrier, x.policy_number, x.premium_cents, x.renews_on FROM property_policies x JOIN properties p ON p.id = x.property_id').all().map((r) => ({ ...r }));
  assert.deepEqual(pols, [{ name: 'Both', carrier: 'Acme Insurance', policy_number: 'P-77', premium_cents: 150000, renews_on: '2027-05-01' }]);
  assert.equal(d.prepare("SELECT insurance_carrier FROM properties WHERE name = 'Both'").get().insurance_carrier, 'Acme Insurance', 'the old fields keep their values');
  d.close();
});

test('typing the fields creates the first records; later edits go to them', () => {
  const t = db.prepare('SELECT * FROM property_taxes WHERE property_id = ?').all(P2.id);
  const pol = db.prepare('SELECT * FROM property_policies WHERE property_id = ?').all(P2.id);
  assert.equal(t.length, 1); assert.equal(t[0].bill_cents, 480000); assert.equal(t[0].first_due_on, inDays(40));
  assert.equal(pol.length, 1); assert.equal(pol[0].carrier, 'Buckeye Mutual'); assert.equal(pol[0].premium_cents, 210000);
  R.update(adm, 'properties', P2.id, { property_tax_annual_cents: 500000, insurance_premium_annual_cents: 225000 });
  assert.equal(db.prepare('SELECT bill_cents FROM property_taxes WHERE id = ?').get(t[0].id).bill_cents, 500000);
  assert.equal(db.prepare('SELECT premium_cents FROM property_policies WHERE id = ?').get(pol[0].id).premium_cents, 225000);
  // A second policy: the fields become a summary.
  R.create(adm, 'property_policies', { property_id: P2.id, carrier: 'Flood Co', kind: 'flood', premium_cents: 80000, renews_on: inDays(300) });
  assert.deepEqual(fields(P2.id), { tax: 500000, due: inDays(40), carrier: 'Buckeye Mutual', num: 'BM-1', premium: 305000, renews: inDays(200) });
  assert.throws(() => R.update(adm, 'properties', P2.id, { insurance_premium_annual_cents: 1 }), /has 2 insurance policies/);
  R.update(adm, 'properties', P2.id, { name: 'Typed Fields 2' }); // other changes are fine
});

test('tax years: installments, mark paid, the summary follows the next unpaid one', async () => {
  const prev = R.create(adm, 'property_taxes', { property_id: P.id, tax_year: 2025, parcel_number: '010-0042', assessed_value_cents: 50000000, bill_cents: 1000000 });
  const cur = R.create(adm, 'property_taxes', { property_id: P.id, tax_year: 2026, parcel_number: '010-0042', assessed_value_cents: 55000000, bill_cents: 1100000,
    first_amount_cents: 550000, first_due_on: inDays(5), second_amount_cents: 550000, second_due_on: inDays(150), appeal_deadline_on: inDays(20) });
  assert.deepEqual([fields(P.id).tax, fields(P.id).due], [1100000, inDays(5)]);
  assert.throws(() => R.create(adm, 'property_taxes', { property_id: P.id, tax_year: 2024, bill_cents: 100, first_amount_cents: 200 }), /more than the bill/);
  assert.throws(() => R.update(adm, 'properties', P.id, { property_tax_annual_cents: 1 }), /has 2 tax records by year/);
  const s = PC.forProperty(P.id);
  assert.equal(s.taxes[0].assessed_change_pct, 10);
  assert.equal(s.unpaid.length, 2);

  // The overview shows the box and lets an admin mark the installment paid.
  const a = client(srv.base, admin.token);
  const page = (await a(`/app/properties/${P.id}`)).text;
  assert.match(page, /Tax &amp; insurance/);
  assert.match(page, /2026 installment 1/);
  assert.match(page, /Property tax due/);
  assert.match(page, /\+10% on 2025/);
  const res = await a(`/app/property_taxes/${cur.id}/paid`, { method: 'POST', form: { installment: '1' } });
  assert.match(loc(res), /installment 1 marked paid/);
  assert.equal(db.prepare('SELECT first_paid_on FROM property_taxes WHERE id = ?').get(cur.id).first_paid_on, new Date().toISOString().slice(0, 10));
  assert.equal(fields(P.id).due, inDays(150), 'next due moves to the second installment');
  assert.match(loc(await a(`/app/property_taxes/${prev.id}/paid`, { method: 'POST', form: { installment: '2' } })), /no installment 2/);
  assert.match(loc(await a(`/app/property_taxes/${cur.id}/paid`, { method: 'POST', form: { installment: '2', paid_on: '2026-02-31' } })), /Enter the date paid/);
});

test('insurance: renew copies the policy a year on and expires the old one', async () => {
  const pol = R.create(adm, 'property_policies', { property_id: P.id, carrier: 'Ohio Casualty', policy_number: 'OC-9', coverage_cents: 400000000, premium_cents: 600000, starts_on: inDays(-340), renews_on: inDays(25), agent_name: 'Jo Agent' });
  assert.equal(fields(P.id).carrier, 'Ohio Casualty');
  const a = client(srv.base, admin.token);
  assert.match((await a(`/app/properties/${P.id}`)).text, /Insurance renews/);
  const res = await a(`/app/property_policies/${pol.id}/renew`, { method: 'POST', form: { premium: '6,450.00' } });
  assert.match(loc(res), /renewed for another year/);
  const rows = db.prepare('SELECT status, starts_on, renews_on, premium_cents, agent_name FROM property_policies WHERE property_id = ? ORDER BY id').all(P.id).map((r) => ({ ...r }));
  const next = new Date(`${inDays(25)}T00:00:00Z`); next.setUTCFullYear(next.getUTCFullYear() + 1);
  assert.deepEqual(rows, [
    { status: 'expired', starts_on: inDays(-340), renews_on: inDays(25), premium_cents: 600000, agent_name: 'Jo Agent' },
    { status: 'active', starts_on: inDays(25), renews_on: next.toISOString().slice(0, 10), premium_cents: 645000, agent_name: 'Jo Agent' },
  ]);
  assert.equal(fields(P.id).premium, 645000);
  assert.match(loc(await a(`/app/property_policies/${pol.id}/renew`, { method: 'POST', form: {} })), /Only an active policy/);
});

test('reminders go to admins and owners, once per stage, never to staff without owner\'s financials', () => {
  const lapsing = R.create(adm, 'property_policies', { property_id: P.id, carrier: 'Short Term Ins', kind: 'liability', renews_on: inDays(-2) });
  PC.remind(); PC.remind();
  const titles = (uid) => db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind LIKE 'property_%' ORDER BY title").all(uid).map((n) => n.title);
  const mine = titles(admin.user.id).filter((t) => t.startsWith('Tax Court'));
  assert.deepEqual(mine, [
    'Tax Court: Short Term Ins policy has lapsed',
    'Tax Court: last day to appeal the 2026 assessment in 20 days',
  ]);
  assert.deepEqual(titles(ownerU.user.id), mine);
  assert.deepEqual(titles(pmU.user.id), []);
  assert.deepEqual(titles(leasingU.user.id), []);
  R.remove(adm, 'property_policies', lapsing.id);
});

test('staff whose role leaves out owner\'s financials see neither the box nor the records', async () => {
  for (const u of [pmU, leasingU]) {
    const c = client(srv.base, u.token);
    const page = (await c(`/app/properties/${P.id}`)).text;
    assert.doesNotMatch(page, /Tax &amp; insurance|installment|\/app\/property_policies\//);
    assert.doesNotMatch((await c('/app/property_taxes')).text, /010-0042/);
    assert.doesNotMatch((await c('/app/property_policies')).text, /Ohio Casualty/);
    const pid = db.prepare('SELECT id FROM property_policies WHERE property_id = ? AND status = ?').get(P.id, 'active').id;
    assert.notEqual((await c(`/app/property_policies/${pid}`)).status, 200);
    const res = await c(`/app/property_policies/${pid}/renew`, { method: 'POST', form: {} });
    assert.notEqual(res.status, 303, 'cannot renew a policy it cannot see');
  }
  // The owner sees the box but cannot change records.
  const own = client(srv.base, ownerU.token);
  assert.match((await own(`/app/properties/${P.id}`)).text, /Tax &amp; insurance/);
  const tid = db.prepare('SELECT id FROM property_taxes WHERE property_id = ? AND tax_year = 2026').get(P.id).id;
  assert.match(loc(await own(`/app/property_taxes/${tid}/paid`, { method: 'POST', form: { installment: '2' } })), /cannot change owner's financials/);
});
