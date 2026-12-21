'use strict';
// QuickBooks Online and Xero file exports of one entity's books: the chart of
// accounts and balanced journal entries, recorded so the same dates are not
// exported twice by mistake.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const B = require('../lib/books');
const X = require('../lib/acct-export');

const { db } = store;
let srv; let admin; let adm; let O; let other; let P; let mgr;
const year = new Date().getUTCFullYear();
const parseCsv = (text) => text.split('\r\n').map((l) => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"')));

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Xena'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  O = R.create(adm, 'owners', { name: 'Export Street LLC', entity_type: 'llc', currency: 'USD' });
  other = R.create(adm, 'owners', { name: 'Other Owner LLC', entity_type: 'llc', currency: 'USD' });
  P = R.create(adm, 'properties', { name: 'Export Court', property_type: 'multifamily', address_line1: '4 Csv Rd', city: 'Albany', state: 'NY' });
  const P2 = R.create(adm, 'properties', { name: 'Elsewhere Flats', property_type: 'multifamily', address_line1: '5 Csv Rd', city: 'Albany', state: 'NY' });
  R.setPropertyOwner(adm, P.id, { owner_id: O.id, ownership_pct: 100 });
  R.setPropertyOwner(adm, P2.id, { owner_id: other.id, ownership_pct: 100 });
  for (const [prop, rent] of [[P, 180000], [P2, 99000]]) {
    const u = R.create(adm, 'units', { property_id: prop.id, unit_number: '1', status: 'occupied' });
    const l = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: `${year}-01-01`, end_date: `${year}-12-31`, rent_cents: rent });
    accounting.createCharge({ lease_id: l.id, kind: 'rent', amount_cents: rent, due_date: `${year}-01-01`, period: `${year}-01` });
    R.create(adm, 'payments', { lease_id: l.id, amount_cents: rent - 30000, method: 'check', received_on: `${year}-01-04` });
  }
  mgr = makeUser('Mel'); R.grantRole(mgr.user.id, 'property_manager');
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(mgr.user.id, P2.id);
});
test.after(() => srv.close());

test('QuickBooks files: account types, balanced journals, the property as class', () => {
  const s = B.scope({ propertyIds: [P.id] });
  const chart = X.chartRows('qbo', s);
  assert.deepEqual(chart[0], ['Account Number', 'Account Name', 'Type', 'Detail Type', 'Description']);
  const byName = Object.fromEntries(chart.slice(1).map((r) => [r[1], r]));
  assert.equal(byName['Operating cash'][2], 'Bank');
  assert.equal(byName['Accounts receivable'][2], 'Accounts receivable (A/R)');
  assert.equal(byName['Rent income'][2], 'Income');
  const { rows, count } = X.journalRows('qbo', s, { from: `${year}-01-01`, to: `${year}-12-31` });
  assert.equal(count, 2);
  const per = new Map();
  for (const r of rows.slice(1)) {
    const v = per.get(r[0]) || 0;
    per.set(r[0], v + Math.round(Number(r[3] || 0) * 100) - Math.round(Number(r[4] || 0) * 100));
    assert.equal(r[6], 'Export Court');
  }
  for (const v of per.values()) assert.equal(v, 0);
  assert.ok(!rows.some((r) => r[6] === 'Elsewhere Flats'));
});

test('Xero files: bank account left out of the chart, signed amounts that net to zero', () => {
  const s = B.scope({ propertyIds: [P.id] });
  const chart = X.chartRows('xero', s);
  assert.ok(!chart.some((r) => r[1] === 'Operating cash'));
  assert.ok(chart.some((r) => r[1] === 'Rent income' && r[2] === 'REVENUE'));
  const { rows } = X.journalRows('xero', s, { from: `${year}-01-01`, to: `${year}-12-31` });
  const per = new Map();
  for (const r of rows.slice(1)) per.set(r[0], (per.get(r[0]) || 0) + Math.round(Number(r[5]) * 100));
  assert.equal(per.size, 2);
  for (const v of per.values()) assert.equal(v, 0);
  assert.ok(rows.slice(1).every((r) => r[6] === 'Property' && r[7] === 'Export Court'));
});

test('downloads are recorded; exporting the same dates again needs a tick; access follows the books', async () => {
  const a = client(srv.base, admin.token);
  const page = await a(`/app/accounting/books/${O.id}/export?from=${year}-01-01&to=${year}-12-31`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Export to QuickBooks Online/);
  assert.match(page.text, /<strong>2<\/strong> entries/);
  assert.match((await a(`/app/accounting/books/${O.id}`)).text, /Export to QuickBooks or Xero/);
  const form = { target: 'qbo', kind: 'journal', from: `${year}-01-01`, to: `${year}-12-31` };
  const first = await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-disposition'), /export-street-llc-qbo-journal-/);
  const csv = parseCsv(first.text);
  assert.equal(csv[0][0], 'Journal No');
  assert.equal(csv.length, 5);
  const again = await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form });
  assert.equal(again.status, 303);
  assert.match(decodeURIComponent(again.headers.get('location').replace(/\+/g, ' ')), /exported before/);
  assert.match((await a(`/app/accounting/books/${O.id}/export?from=${year}-01-01&to=${year}-12-31`)).text, /Already exported to QuickBooks Online/);
  assert.equal((await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form: { ...form, again: '1' } })).status, 200);
  // Xero is tracked separately; the chart can be downloaded any time.
  assert.equal((await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form: { ...form, target: 'xero' } })).status, 200);
  const chart = await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form: { target: 'xero', kind: 'accounts', from: form.from, to: form.to } });
  assert.match(chart.text, /\*Code/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM accounting_exports WHERE book_key = ?").get(`entity-${O.id}`).n, 4);
  assert.equal((await a(`/app/accounting/books/${O.id}/export`, { method: 'POST', form: { ...form, target: 'sage' } })).status, 303);

  const m = client(srv.base, mgr.token);
  assert.equal((await m(`/app/accounting/books/${O.id}/export`)).status, 404);
  assert.equal((await m(`/app/accounting/books/${O.id}/export`, { method: 'POST', form })).status, 404);
  assert.equal((await m(`/app/accounting/books/${other.id}/export`)).status, 200);
  assert.equal((await m('/app/accounting/books/unassigned/export')).status, 404);
});
