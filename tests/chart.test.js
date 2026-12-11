'use strict';
// Customizable chart of accounts: numbering and sub-account rules, who may
// change it, turning accounts off and deleting unused ones, balances rolled up
// to parents, CSV export and all-or-nothing import, and pickers that hide
// turned-off accounts.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const chart = require('../lib/chart');

let srv; let admin; let adm; let acctAll; let acctOne; let pm; let P;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const byCode = (code) => store.db.prepare('SELECT * FROM gl_accounts WHERE code = ?').get(code);
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Cara');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Birch Plaza', property_type: 'commercial', address_line1: '4 Birch', city: 'Tulsa', state: 'OK' });
  acctAll = makeUser('Ada');
  staff.assign(adm, acctAll.user.id, { role_id: roleId('accountant'), all_properties: true });
  acctOne = makeUser('Ben');
  staff.assign(adm, acctOne.user.id, { role_id: roleId('accountant') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acctOne.user.id, P.id);
  pm = makeUser('Pat');
  staff.assign(adm, pm.user.id, { role_id: roleId('property_manager') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(pm.user.id, P.id);
});
test.after(() => srv.close());

test('who may change the chart: admins and all-property accounting editors; others only read', async () => {
  assert.ok(chart.canManage(adm));
  assert.ok(chart.canManage(R.accessFor(acctAll.user)));
  assert.ok(!chart.canManage(R.accessFor(acctOne.user)), 'accountant on one property');
  assert.ok(!chart.canManage(R.accessFor(pm.user)), 'property managers have no accounting edit for the chart');

  let res = await client(srv.base, acctAll.token)('/app/accounting/chart', { method: 'POST', form: { code: '5810', name: 'Snow removal', type: 'expense', is_maintenance: '1' } });
  assert.equal(res.status, 303);
  assert.match(loc(res), /done=Added 5810 Snow removal/);
  assert.equal(byCode('5810').is_maintenance, 1);

  res = await client(srv.base, acctOne.token)('/app/accounting/chart', { method: 'POST', form: { code: '5820', name: 'Pest control', type: 'expense' } });
  assert.equal(res.status, 403);
  assert.equal(byCode('5820'), undefined);
  const page = (await client(srv.base, acctOne.token)('/app/accounting/chart')).text;
  assert.match(page, /Snow removal/);
  assert.doesNotMatch(page, /Add an account/);
  assert.equal((await client(srv.base, acctOne.token)(`/app/gl_accounts/${byCode('5810').id}`, { method: 'PATCH', json: { name: 'x' } })).status >= 400, true);
  // The API follows the same rule.
  assert.throws(() => R.update(R.accessFor(acctOne.user), 'gl_accounts', byCode('5810').id, { name: 'Renamed' }), /permission/);
});

test('numbering and sub-accounts: code fits the type, parent of the same type, no loops, 3 levels', () => {
  assert.throws(() => R.create(adm, 'gl_accounts', { code: '1500', name: 'Wrong', type: 'expense' }), /expense account codes start with 5 to 9/);
  assert.throws(() => R.create(adm, 'gl_accounts', { code: '5500', name: 'Dup', type: 'expense' }), /already exists/);
  const repairs = byCode('5000');
  const plumbing = R.create(adm, 'gl_accounts', { code: '5010', name: 'Plumbing', type: 'expense', parent_id: repairs.id });
  assert.equal(plumbing.parent_id, repairs.id);
  assert.throws(() => R.create(adm, 'gl_accounts', { code: '4910', name: 'Bad parent', type: 'income', parent_id: repairs.id }), /same type/);
  const drains = R.create(adm, 'gl_accounts', { code: '5011', name: 'Drains', type: 'expense', parent_id: plumbing.id });
  assert.throws(() => R.create(adm, 'gl_accounts', { code: '5012', name: 'Too deep', type: 'expense', parent_id: drains.id }), /3 levels/);
  assert.throws(() => R.update(adm, 'gl_accounts', repairs.id, { parent_id: drains.id }), /sub-accounts/);
  // Built-in accounts can be renamed and renumbered.
  const rent = byCode('4000');
  R.update(adm, 'gl_accounts', rent.id, { name: 'Base rent income', code: '4001' });
  assert.equal(store.db.prepare('SELECT name FROM gl_accounts WHERE system_key = ?').get('rent').name, 'Base rent income');
  assert.throws(() => R.update(adm, 'gl_accounts', rent.id, { code: '5001' }), /income account codes start with 4/);
  R.update(adm, 'gl_accounts', rent.id, { name: 'Rent income', code: '4000' });
});

test('turning off and deleting: blocked for built-in, used, linked or parent accounts', async () => {
  const a = client(srv.base, admin.token);
  const cash = byCode('1000');
  let res = await a(`/app/accounting/chart/${cash.id}/active`, { method: 'POST', form: { active: '0' } });
  assert.match(loc(res), /built-in account/);
  assert.equal(byCode('1000').active, 1);

  const fuel = R.create(adm, 'gl_accounts', { code: '5830', name: 'Fuel', type: 'expense' });
  accounting.post({ date: accounting.today(), memo: 'Fuel', source_type: 'manual', property_id: P.id, lines: [{ account: fuel.id, debit: 4500 }, { account: 'cash', credit: 4500 }] });
  res = await a(`/app/accounting/chart/${fuel.id}/active`, { method: 'POST', form: { active: '0' } });
  assert.match(loc(res), /still has a balance/);
  res = await a(`/app/accounting/chart/${fuel.id}/delete`, { method: 'POST', form: {} });
  assert.match(loc(res), /ledger activity/);
  accounting.post({ date: accounting.today(), memo: 'Reclass fuel', source_type: 'manual', property_id: P.id, lines: [{ account: 'repairs', debit: 4500 }, { account: fuel.id, credit: 4500 }] });
  res = await a(`/app/accounting/chart/${fuel.id}/active`, { method: 'POST', form: { active: '0' } });
  assert.match(loc(res), /is now off/);
  assert.equal(byCode('5830').active, 0);
  assert.ok(byCode('5830'), 'used accounts are never deleted');

  const parent = byCode('5010');
  res = await a(`/app/accounting/chart/${parent.id}/active`, { method: 'POST', form: { active: '0' } });
  assert.match(loc(res), /active sub-accounts/);
  res = await a(`/app/accounting/chart/${parent.id}/delete`, { method: 'POST', form: {} });
  assert.match(loc(res), /has sub-accounts/);
  const unused = R.create(adm, 'gl_accounts', { code: '5840', name: 'Unused', type: 'expense' });
  res = await a(`/app/accounting/chart/${unused.id}/delete`, { method: 'POST', form: {} });
  assert.match(loc(res), /Deleted 5840/);
  assert.equal(byCode('5840'), undefined);
  assert.ok(balanced());

  // Turned-off accounts leave the pickers, except where already chosen.
  const form = (await a('/app/bills/new')).text;
  assert.doesNotMatch(form, /5830 Fuel/);
  assert.match(form, /5011 Drains/);
});

test('balances roll up to parents; the page groups by type; CSV round trip', async () => {
  const today = accounting.today();
  accounting.post({ date: today, memo: 'Drain job', source_type: 'manual', property_id: P.id, lines: [{ account: byCode('5011').id, debit: 30000 }, { account: 'cash', credit: 30000 }] });
  accounting.post({ date: today, memo: 'Pipe', source_type: 'manual', property_id: P.id, lines: [{ account: byCode('5010').id, debit: 12000 }, { account: 'cash', credit: 12000 }] });
  const rows = chart.tree({ propertyIds: [P.id] });
  const plumbing = rows.find((r) => r.code === '5010');
  assert.equal(plumbing.balance_cents, 12000);
  assert.equal(plumbing.total_cents, 42000);
  const repairs = rows.find((r) => r.code === '5000');
  assert.equal(repairs.total_cents - repairs.balance_cents, 42000);
  assert.equal(rows.find((r) => r.code === '5011').depth, 2);
  assert.ok(rows.findIndex((r) => r.code === '5011') > rows.findIndex((r) => r.code === '5010'));
  assert.equal(rows.find((r) => r.code === '1000').total_cents < 0, true, 'cash went out');

  const a = client(srv.base, admin.token);
  const page = (await a('/app/accounting/chart')).text;
  for (const h of ['Assets', 'Liabilities', 'Equity', 'Income', 'Expenses']) assert.match(page, new RegExp(`<h2>${h}</h2>`));
  assert.match(page, /coa-d2/);
  assert.doesNotMatch(page, /5830 Fuel/, 'turned-off accounts are hidden by default');
  assert.match((await a('/app/accounting/chart?inactive=1')).text, /5830/);
  const csv = (await a('/app/accounting/chart?format=csv')).text;
  assert.match(csv, /^"code","name","type","parent_code"/);
  assert.match(csv, /"5011","Drains","expense","5010"/);

  // The menu links to the chart page and keeps the plain list.
  const app = (await a('/app')).text;
  assert.match(app, /href="\/app\/accounting\/chart"/);
  assert.match(app, /href="\/app\/gl_accounts"[^>]*>Money categories list</);
});

test('CSV import adds and updates accounts, and applies all rows or none', async () => {
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM gl_accounts').get().n;
  const bad = 'code,name,type,parent_code\n5900,Other expenses,expense,\n5850,Signage,expense,\n1900,Broken,expense,\n5860,Orphan,expense,9999\n';
  assert.throws(() => chart.importCsv(bad, adm), (err) => /Nothing was imported/.test(err.message) && /Row 4/.test(err.message) && /Row 5/.test(err.message));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM gl_accounts').get().n, before);
  assert.equal(byCode('5850'), undefined);

  const good = 'Code,Name,Type,Parent code,Description,Maintenance\n5850,Signage,expense,,Signs and banners,no\n5851,Monument sign,expense,5850,,yes\n5010,Plumbing repairs,expense,5000,,\n4000,Rent income,income,,,\n';
  const out = chart.importCsv(good, adm);
  assert.deepEqual(out, { added: 2, updated: 1, unchanged: 1 });
  assert.equal(byCode('5851').parent_id, byCode('5850').id);
  assert.equal(byCode('5851').is_maintenance, 1);
  assert.equal(byCode('5850').description, 'Signs and banners');
  assert.equal(byCode('5010').name, 'Plumbing repairs');
  assert.throws(() => chart.importCsv('code,name,type\n4000,Rent income,expense\n', adm), /type never changes/);
  assert.throws(() => chart.importCsv('code,name,type\n5870,X,expense\n', R.accessFor(acctOne.user)), /permission/);
  const res = await client(srv.base, admin.token)('/app/accounting/chart/import', { method: 'POST', form: { csv: 'code,name,type\n5870,Security patrol,expense\n' } });
  assert.match(loc(res), /1 added, 0 updated/);
  assert.ok(byCode('5870'));
  assert.ok(balanced());
});

test('every change to an account is in the audit history', () => {
  const a = byCode('5850');
  const n = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'gl_accounts' AND entity_id = ?").get(String(a.id)).n;
  assert.ok(n >= 1);
});
