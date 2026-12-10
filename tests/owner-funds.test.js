'use strict';
// Owner contributions (money in from owners) and the direct-method cash flow
// statement: the books must balance, voids reverse, and the cash flow reconciles.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');

let srv; let admin; let adm; let acct; let leasing; let ownerU; let P; let P2; let owner;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const today = accounting.today();
const period = today.slice(0, 7);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Faye');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Cedar Court', property_type: 'multifamily', address_line1: '9 Cedar', city: 'Reno', state: 'NV' });
  P2 = R.create(adm, 'properties', { name: 'Elm Annex', property_type: 'multifamily', address_line1: '3 Elm', city: 'Reno', state: 'NV' });
  owner = R.create(adm, 'owners', { name: 'Cedar Partners', email: 'cedar-own@example.com' });
  R.setPropertyOwner(adm, P.id, { owner_id: owner.id, ownership_pct: 100 });
  acct = makeUser('Abe');
  staff.assign(adm, acct.user.id, { role_id: roleId('accountant') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acct.user.id, P.id);
  leasing = makeUser('Lea');
  staff.assign(adm, leasing.user.id, { role_id: roleId('leasing_agent') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasing.user.id, P.id);
  ownerU = makeUser('Otto');
  R.grantRole(ownerU.user.id, 'owner');
  store.db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, owner.id);
});
test.after(() => srv.close());

test('a contribution posts cash in and owner equity, shows on the statement, and void reverses it', async () => {
  const a = client(srv.base, acct.token);
  let res = await a('/app/accounting/contributions', { method: 'POST', form: { owner_id: String(owner.id), property_id: String(P.id), period, amount: '2,500.00', received_on: today, method: 'wire', reference: 'W-77', purpose: 'Roof replacement' } });
  assert.equal(res.status, 303);
  assert.match(loc(res), /#contributions$/);
  assert.doesNotMatch(loc(res), /error=/);
  const c = store.db.prepare('SELECT * FROM owner_contributions WHERE owner_id = ?').get(owner.id);
  assert.equal(c.amount_cents, 250000);
  assert.equal(c.status, 'recorded');
  const lines = store.db.prepare(`SELECT a.system_key, l.debit_cents, l.credit_cents, l.property_id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.source_type = 'contribution' AND e.source_id = ?`).all(c.id);
  assert.deepEqual(lines.map((l) => [l.system_key, l.debit_cents, l.credit_cents]).sort(), [['cash', 250000, 0], ['contributions', 0, 250000]]);
  assert.ok(lines.every((l) => l.property_id === P.id));
  assert.ok(balanced());

  const st = accounting.ownerStatement(owner.id, period);
  assert.equal(st.totals.contributions_cents, 250000);
  assert.equal(st.properties[0].contributions_cents, 250000);
  const page = (await a(`/app/accounting/owner-statement?owner_id=${owner.id}&period=${period}`)).text;
  assert.match(page, /Owner contributions/);
  assert.match(page, /Roof replacement/);
  assert.match(page, /Record contribution/);

  res = await a(`/app/accounting/contributions/${c.id}/void`, { method: 'POST', form: { period } });
  assert.equal(res.status, 303);
  assert.equal(store.db.prepare('SELECT status FROM owner_contributions WHERE id = ?').get(c.id).status, 'void');
  assert.equal(accounting.ownerStatement(owner.id, period).totals.contributions_cents, 0);
  assert.ok(balanced());
  const net = store.db.prepare(`SELECT SUM(l.debit_cents - l.credit_cents) AS s FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE a.system_key = 'contributions' AND l.property_id = ?`).get(P.id).s;
  assert.equal(net, 0);
});

test('validation: amount, date, method and ownership are checked', async () => {
  const base = { owner_id: owner.id, property_id: P.id, amount_cents: 1000, received_on: today, method: 'ach' };
  assert.throws(() => accounting.recordContribution({ ...base, amount_cents: 0 }), /amount/);
  assert.throws(() => accounting.recordContribution({ ...base, received_on: '2099-01-01' }), /future/);
  assert.throws(() => accounting.recordContribution({ ...base, received_on: 'soon' }), /date/);
  assert.throws(() => accounting.recordContribution({ ...base, method: 'bitcoin' }), /method/);
  assert.throws(() => accounting.recordContribution({ ...base, property_id: P2.id }), /does not own/);
  const a = client(srv.base, acct.token);
  const res = await a('/app/accounting/contributions', { method: 'POST', form: { owner_id: String(owner.id), property_id: String(P.id), period, amount: '-5', received_on: today, method: 'ach' } });
  assert.match(loc(res), /error=amount/);
  assert.ok(balanced());
});

test('roles: only accounting staff of the property record; owners only read', async () => {
  const form = { owner_id: String(owner.id), property_id: String(P.id), period, amount: '100', received_on: today, method: 'check' };
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM owner_contributions').get().n;
  let res = await client(srv.base, leasing.token)('/app/accounting/contributions', { method: 'POST', form });
  assert.ok([403, 404].includes(res.status), `leasing agent got ${res.status}`);
  res = await client(srv.base, ownerU.token)('/app/accounting/contributions', { method: 'POST', form });
  assert.ok([403, 404].includes(res.status), `owner got ${res.status}`);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM owner_contributions').get().n, before);
  const id = accounting.recordContribution({ owner_id: owner.id, property_id: P.id, amount_cents: 7000, received_on: today, method: 'check', purpose: 'Owner view check' });
  res = await client(srv.base, ownerU.token)(`/app/accounting/contributions/${id}/void`, { method: 'POST', form: { period } });
  assert.ok([403, 404].includes(res.status));
  assert.equal(store.db.prepare('SELECT status FROM owner_contributions WHERE id = ?').get(id).status, 'recorded');
  const page = (await client(srv.base, ownerU.token)(`/app/accounting/owner-statement?owner_id=${owner.id}&period=${period}`)).text;
  assert.match(page, /Owner view check/);
  assert.doesNotMatch(page, /Record contribution/);
});

test('cash flow: opening plus net change equals closing; contributions are financing, capex investing', async () => {
  const from = `${today.slice(0, 4)}-01-01`;
  const before = accounting.cashFlow({ propertyIds: [P.id], from, to: today });
  accounting.recordContribution({ owner_id: owner.id, property_id: P.id, amount_cents: 400000, received_on: today, method: 'wire' });
  accounting.post({ date: today, memo: 'New boiler', source_type: 'manual', property_id: P.id, lines: [
    { account: 'capex', debit: 150000 }, { account: 'cash', credit: 150000 }] });
  accounting.post({ date: today, memo: 'Plumber', source_type: 'manual', property_id: P.id, lines: [
    { account: 'repairs', debit: 20000 }, { account: 'cash', credit: 20000 }] });
  const cf = accounting.cashFlow({ propertyIds: [P.id], from, to: today });
  assert.ok(cf.reconciles);
  assert.equal(cf.opening_cents + cf.net_change_cents, cf.closing_cents);
  assert.equal(cf.totals.financing - before.totals.financing, 400000);
  assert.equal(cf.totals.investing - before.totals.investing, -150000);
  assert.equal(cf.totals.operating - before.totals.operating, -20000);
  assert.equal(cf.net_change_cents - before.net_change_cents, 230000);
  assert.ok(balanced());

  const a = client(srv.base, acct.token);
  const page = (await a(`/app/accounting/statements?property_id=${P.id}`)).text;
  assert.match(page, /Cash flow/);
  assert.match(page, /reconciles/);
  const csv = (await a(`/app/accounting/statements?property_id=${P.id}&report=cashflow&format=csv`)).text;
  assert.match(csv, /Closing cash/);
  assert.match(csv, /financing/);
});
