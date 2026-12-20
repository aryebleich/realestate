'use strict';
// Separate books per legal entity: each property's ledger belongs to the
// owner that keeps its books; each entity's statements balance on their own,
// a holding company can be consolidated with the entities below it in the
// same currency, and different currencies are never added together.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const B = require('../lib/books');

const { db } = store;
let srv; let admin; let adm; let A; let Bco; let C; let P1; let P2; let P3; let P4; let mgr;
const year = new Date().getUTCFullYear();
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const lastYear = `${year - 1}-06-15`;

function leaseAt(P, rent) {
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '1', status: 'occupied' });
  return R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: `${year - 1}-01-01`, end_date: `${year + 1}-12-31`, rent_cents: rent });
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Ada'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  A = R.create(adm, 'owners', { name: 'Alpha Holdings LLC', entity_type: 'llc', currency: 'USD' });
  Bco = R.create(adm, 'owners', { name: 'Beta Street LLC', entity_type: 'llc', currency: 'USD', parent_owner_id: A.id });
  C = R.create(adm, 'owners', { name: 'Canal BV', entity_type: 'corporation', currency: 'EUR', parent_owner_id: A.id });
  const prop = (name) => R.create(adm, 'properties', { name, property_type: 'multifamily', address_line1: '1 Ledger Way', city: 'Albany', state: 'NY' });
  P1 = prop('Alpha Court'); P2 = prop('Beta Flats'); P3 = prop('Canal House'); P4 = prop('Loose Lot');
  // Adding the only owner fills in who keeps the books.
  R.setPropertyOwner(adm, P1.id, { owner_id: A.id, ownership_pct: 100 });
  R.setPropertyOwner(adm, P2.id, { owner_id: Bco.id, ownership_pct: 100 });
  R.setPropertyOwner(adm, P3.id, { owner_id: C.id, ownership_pct: 100 });
  const l1 = leaseAt(P1, 200000); const l2 = leaseAt(P2, 100000); const l3 = leaseAt(P3, 50000); const l4 = leaseAt(P4, 30000);
  accounting.createCharge({ lease_id: l1.id, kind: 'rent', amount_cents: 200000, due_date: lastYear, period: lastYear.slice(0, 7) });
  accounting.createCharge({ lease_id: l1.id, kind: 'rent', amount_cents: 200000, due_date: `${year}-01-01`, period: `${year}-01` });
  R.create(adm, 'payments', { lease_id: l1.id, amount_cents: 150000, method: 'check', received_on: `${year}-01-03` });
  accounting.createCharge({ lease_id: l2.id, kind: 'rent', amount_cents: 100000, due_date: `${year}-01-01`, period: `${year}-01` });
  accounting.createCharge({ lease_id: l3.id, kind: 'rent', amount_cents: 50000, due_date: `${year}-01-01`, period: `${year}-01` });
  accounting.createCharge({ lease_id: l4.id, kind: 'rent', amount_cents: 30000, due_date: `${year}-01-01`, period: `${year}-01` });
  mgr = makeUser('Pam'); R.grantRole(mgr.user.id, 'property_manager');
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(mgr.user.id, P2.id);
});
test.after(() => srv.close());

test('each entity has its own books that balance; earlier years show as retained earnings', () => {
  for (const [P, O] of [[P1, A], [P2, Bco], [P3, C]]) assert.equal(db.prepare('SELECT books_owner_id FROM properties WHERE id = ?').get(P.id).books_owner_id, O.id);
  assert.equal(db.prepare('SELECT books_owner_id FROM properties WHERE id = ?').get(P4.id).books_owner_id, null);
  const all = [P1, P2, P3, P4].map((p) => p.id);
  const a = B.entityBooks(A.id, all, { from: `${year}-01-01`, to: `${year}-12-31` });
  assert.deepEqual(a.props.map((p) => p.name), ['Alpha Court']);
  assert.equal(a.st.income.total_income_cents, 200000);
  assert.ok(a.st.trial.balanced);
  assert.ok(a.st.balance.balances);
  assert.equal(a.st.balance.retained_cents, 200000);
  assert.equal(a.st.balance.current_cents, 200000);
  assert.equal(a.st.balance.total_assets_cents, 400000); // 250,000 still owed + 150,000 cash
  // Consolidated: Beta is added; Canal (EUR) is listed, never added.
  const c = B.entityBooks(A.id, all, { from: `${year}-01-01`, to: `${year}-12-31`, consolidated: true });
  assert.equal(c.st.income.total_income_cents, 300000);
  assert.deepEqual(c.otherCurrency.map((o) => o.name), ['Canal BV']);
  assert.ok(c.st.balance.balances);
  // The overview: one total per currency, plus what is not assigned.
  const ov = B.overview(adm, all, { from: `${year}-01-01`, to: `${year}-12-31` });
  assert.deepEqual(ov.rows.map((r) => r.owner.name), ['Alpha Holdings LLC', 'Beta Street LLC', 'Canal BV']);
  assert.equal(ov.unassigned.st.income.total_income_cents, 30000);
  const usd = ov.totals.find((t) => t.currency === 'USD'); const eur = ov.totals.find((t) => t.currency === 'EUR');
  assert.equal(usd.income_cents, 330000);
  assert.equal(eur.income_cents, 50000);
  // Every line lands in exactly one set of books.
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  const total = ov.rows.reduce((s, r) => s + r.st.trial.debits, 0) + ov.unassigned.st.trial.debits;
  assert.equal(total, tb.reduce((s, r) => s + r.debits, 0));
});

test('the property form only accepts one of its owners as the books entity', () => {
  assert.throws(() => R.update(adm, 'properties', P1.id, { books_owner_id: Bco.id }), /one of this property's owners/);
  R.setPropertyOwner(adm, P4.id, { owner_id: Bco.id, ownership_pct: 100 });
  assert.equal(db.prepare('SELECT books_owner_id FROM properties WHERE id = ?').get(P4.id).books_owner_id, Bco.id);
  R.update(adm, 'properties', P4.id, { books_owner_id: null });
  assert.equal(db.prepare('SELECT books_owner_id FROM properties WHERE id = ?').get(P4.id).books_owner_id, null);
  // Unrelated edits still save.
  R.update(adm, 'properties', P1.id, { year_built: 1990 });
});

test('pages and exports; a manager sees only the books of properties they manage', async () => {
  const a = client(srv.base, admin.token);
  const ov = await a(`/app/accounting/books?from=${year}-01-01&to=${year}-12-31`);
  assert.equal(ov.status, 200);
  assert.match(ov.text, /Alpha Holdings LLC/);
  assert.match(ov.text, /Not assigned/);
  assert.match(ov.text, /€500\.00/);
  const page = await a(`/app/accounting/books/${A.id}?from=${year}-01-01&to=${year}-12-31&consolidated=1`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Balance sheet/);
  assert.match(page.text, /Not added \(different currency\): Canal BV \(EUR\)/);
  assert.match(page.text, /✓ balances/);
  const gl = await a(`/app/accounting/books/${A.id}?from=${year}-01-01&to=${year}-12-31&report=gl&format=csv`);
  assert.match(gl.headers.get('content-type'), /text\/csv/);
  assert.match(gl.text, /Alpha Court/);
  assert.doesNotMatch(gl.text, /Beta Flats/);
  for (const rep of ['pl', 'bs', 'trial']) assert.equal((await a(`/app/accounting/books/${A.id}?report=${rep}&format=csv`)).status, 200);
  assert.equal((await a('/app/accounting/books/unassigned')).status, 200);
  assert.match((await a('/app/accounting/books?format=csv')).text, /Beta Street LLC/);

  const m = client(srv.base, mgr.token);
  const mine = await m('/app/accounting/books');
  assert.equal(mine.status, 200);
  assert.match(mine.text, /Beta Street LLC/);
  assert.doesNotMatch(mine.text, /Alpha Holdings LLC|Not assigned/);
  assert.equal((await m(`/app/accounting/books/${A.id}`)).status, 404);
  assert.equal((await m('/app/accounting/books/unassigned')).status, 404);
  assert.equal((await m(`/app/accounting/books/${Bco.id}`)).status, 200);
});
