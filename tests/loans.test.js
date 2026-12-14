'use strict';
// Loans: more than one per property, the old mortgage fields moved into the
// first loan without losing data and kept in step both ways, maturity and
// rate-reset reminders, and owner's financials hidden from staff whose role
// leaves them out.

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
const L = require('../lib/loans');

const { db } = store;
let srv; let admin; let adm; let ownerU; let leasingU; let P; let P2;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const prop = (id) => db.prepare('SELECT mortgage_lender, mortgage_balance_cents, mortgage_payment_cents, mortgage_rate_pct FROM properties WHERE id = ?').get(id);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Lena'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Loan Court', property_type: 'multifamily', address_line1: '9 Loan Ct', city: 'Toledo', state: 'OH', estimated_value_cents: 100000000 });
  P2 = R.create(adm, 'properties', { name: 'Typed Mortgage', property_type: 'single_family', address_line1: '3 Oak', city: 'Toledo', state: 'OH',
    mortgage_lender: 'First Bank', mortgage_balance_cents: 20000000, mortgage_payment_cents: 150000, mortgage_rate_pct: 6.5 });
  ownerU = makeUser('Omar');
  const o = R.create(adm, 'owners', { name: 'Loan Court LLC', entity_type: 'llc' });
  db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, o.id);
  R.grantRole(ownerU.user.id, 'owner');
  db.prepare('INSERT INTO property_ownerships (property_id, owner_id, ownership_pct) VALUES (?, ?, 100)').run(P.id, o.id);
  leasingU = makeUser('Lou');
  staff.assign(adm, leasingU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
});
test.after(() => srv.close());

test('the single mortgage fields move into the first loan when the database is upgraded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-loans-'));
  const d = new DatabaseSync(path.join(dir, 'x.db'));
  d.exec('PRAGMA foreign_keys = ON');
  migrate(d, { dataDir: dir });
  // A database from before this change: drop the loans table and mark 030 not applied.
  d.exec('DROP TABLE loans; DELETE FROM schema_migrations WHERE version = 30');
  d.prepare(`INSERT INTO properties (name, address_line1, city, mortgage_lender, mortgage_balance_cents, mortgage_payment_cents, mortgage_rate_pct)
    VALUES ('Old', '1 Old St', 'Dayton', 'Old Bank', 12345600, 98700, 5.25), ('Free and clear', '2 Old St', 'Dayton', NULL, NULL, NULL, NULL),
           ('Balance only', '3 Old St', 'Dayton', '  ', 5000000, NULL, NULL)`).run();
  assert.deepEqual(migrate(d, { dataDir: dir }), ['030_loans.js']);
  const rows = d.prepare('SELECT p.name, l.lender, l.balance_cents, l.payment_cents, l.rate_pct, l.status FROM loans l JOIN properties p ON p.id = l.property_id ORDER BY l.id').all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { name: 'Old', lender: 'Old Bank', balance_cents: 12345600, payment_cents: 98700, rate_pct: 5.25, status: 'active' },
    { name: 'Balance only', lender: 'Mortgage', balance_cents: 5000000, payment_cents: null, rate_pct: null, status: 'active' },
  ]);
  assert.equal(d.prepare("SELECT mortgage_lender FROM properties WHERE name = 'Old'").get().mortgage_lender, 'Old Bank', 'the old fields keep their values');
  d.close();
});

test('two loans on one property; the mortgage fields show their summary', () => {
  const first = R.create(adm, 'loans', { property_id: P.id, lender: 'Main Street Bank', balance_cents: 40000000, rate_pct: 6, payment_cents: 250000, escrow_cents: 60000, maturity_on: inDays(400) });
  R.create(adm, 'loans', { property_id: P.id, lender: 'Credit Union', kind: 'line_of_credit', lien_position: 2, balance_cents: 10000000, rate_pct: 9, payment_cents: 80000, maturity_on: inDays(60) });
  assert.deepEqual({ ...prop(P.id) }, { mortgage_lender: 'Main Street Bank', mortgage_balance_cents: 50000000, mortgage_payment_cents: 330000, mortgage_rate_pct: 6 });
  const s = L.forProperty(P.id);
  assert.equal(s.active, 2);
  assert.equal(s.rate_pct, 6.6, 'average rate weighted by balance');
  assert.equal(s.next_maturity.lender, 'Credit Union');
  // With two loans the property's mortgage fields are a summary only.
  assert.throws(() => R.update(adm, 'properties', P.id, { mortgage_balance_cents: 1 }), /has 2 loans/);
  // Unchanged values (a full form post) are fine.
  R.update(adm, 'properties', P.id, { ...prop(P.id), name: 'Loan Court' });
  assert.throws(() => R.create(adm, 'loans', { property_id: P.id, lender: 'X', start_on: '2026-05-01', maturity_on: '2026-01-01' }), /after the loan start/);
  // Paying one off drops it from the summary; deleting brings the total back in step.
  R.update(adm, 'loans', first.id, { status: 'paid_off' });
  assert.equal(prop(P.id).mortgage_balance_cents, 10000000);
  assert.equal(prop(P.id).mortgage_lender, 'Credit Union');
  R.update(adm, 'loans', first.id, { status: 'active' });
});

test('typing the mortgage fields creates the first loan, then edits that loan', () => {
  const loans = db.prepare('SELECT * FROM loans WHERE property_id = ?').all(P2.id);
  assert.equal(loans.length, 1);
  assert.equal(loans[0].lender, 'First Bank');
  assert.equal(loans[0].balance_cents, 20000000);
  R.update(adm, 'properties', P2.id, { mortgage_balance_cents: 19500000, mortgage_rate_pct: 6.25 });
  const l = db.prepare('SELECT * FROM loans WHERE property_id = ?').get(P2.id);
  assert.equal(l.balance_cents, 19500000);
  assert.equal(l.rate_pct, 6.25);
  assert.equal(l.payment_cents, 150000, 'fields not changed stay as they were');
  R.update(adm, 'loans', l.id, { balance_cents: 19000000 });
  assert.equal(prop(P2.id).mortgage_balance_cents, 19000000);
  R.remove(adm, 'loans', l.id);
  assert.deepEqual({ ...prop(P2.id) }, { mortgage_lender: null, mortgage_balance_cents: null, mortgage_payment_cents: null, mortgage_rate_pct: null });
});

test('maturity and rate-reset reminders go to admins and owners, once per stage', () => {
  const reset = R.create(adm, 'loans', { property_id: P.id, lender: 'Adjustable Co', kind: 'adjustable', lien_position: 3, balance_cents: 100, rate_resets_on: inDays(10) });
  try { L.remindMaturities(); L.remindMaturities(); } finally { R.remove(adm, 'loans', reset.id); }
  const titles = (uid) => db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind LIKE 'loan_%' ORDER BY id").all(uid).map((n) => n.title).sort();
  assert.deepEqual(titles(admin.user.id), ['Loan Court: Adjustable Co rate resets in 10 days', 'Loan Court: Credit Union loan matures in 60 days']);
  assert.deepEqual(titles(ownerU.user.id), titles(admin.user.id));
  assert.deepEqual(titles(leasingU.user.id), [], 'leasing agents do not see owner\'s financials');
});

test('the property overview shows loans to those who see owner\'s financials only', async () => {
  const page = (await client(srv.base, admin.token)(`/app/properties/${P.id}`)).text;
  assert.match(page, /<h2>Loans<\/h2>/);
  assert.match(page, /Owed on 2 active loans/);
  assert.match(page, /Loan matures/);
  assert.match(page, /2 loans →/);
  assert.match((await client(srv.base, ownerU.token)(`/app/properties/${P.id}`)).text, /<h2>Loans<\/h2>/);
  const agent = client(srv.base, leasingU.token);
  const ap = (await agent(`/app/properties/${P.id}`)).text;
  assert.doesNotMatch(ap, /<h2>Loans<\/h2>|Credit Union/);
  assert.doesNotMatch((await agent('/app/loans')).text, /Credit Union|Main Street Bank/);
  assert.notEqual((await agent(`/app/loans/${L.activeLoans(P.id)[0].id}`)).status, 200);
  const list = (await client(srv.base, admin.token)(`/app/loans?property_id=${P.id}`)).text;
  assert.match(list, /Main Street Bank/);
  assert.match(list, /Credit Union/);
});
