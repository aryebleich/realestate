'use strict';
// Live bank feeds (Plaid adapter) with a recorded stand-in for Plaid: connect
// through the hosted page, the token is stored encrypted, the account is picked
// by its last 4 digits (or chosen), sync adds posted lines from the right
// account once and auto-matches them, changes and removals respect matched
// lines, a bank sign-in request asks for Reconnect, disconnect keeps the lines,
// roles, and nothing shows without Plaid keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const F = require('../lib/bankfeed');

const { db } = store;
const KEYS = { PLAID_CLIENT_ID: 'client_test', PLAID_SECRET: 'secret_test' };
let srv; let adm; let admin; let acct; let leasingU; let tenantU; let bank; let bank2; let P; let lease;
const calls = [];
let pages = []; let syncError = null; let accounts = null;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const lines = (bid) => db.prepare('SELECT * FROM bank_transactions WHERE bank_account_id = ? ORDER BY posted_on, id').all(bid);
const balanced = () => { const tb = accounting.trialBalance({ asOf: '2099-12-31' }); return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0); };
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const tx = (id, amount, date, extra = {}) => ({ transaction_id: id, account_id: 'acc_chk', amount, date, name: `Line ${id}`, pending: false, ...extra });

test.before(async () => {
  Object.assign(process.env, KEYS);
  F.adapter.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
    const path = new URL(url).pathname;
    if (path === '/link/token/create') return ok({ link_token: `link-sandbox-${calls.length}`, hosted_link_url: `https://secure.plaid.com/hl/${calls.length}` });
    if (path === '/link/token/get') {
      return ok({ link_sessions: [{ finished_at: '2026-12-13T12:00:00Z', results: { item_add_results: body.link_token && accounts ? [{ public_token: 'public-sandbox-1', institution: { name: 'First Test Bank' }, accounts }] : [] } }] });
    }
    if (path === '/item/public_token/exchange') return ok({ access_token: 'access-sandbox-SECRET', item_id: 'item_1' });
    if (path === '/transactions/sync') {
      if (syncError) { const e = syncError; syncError = null; return new Response(JSON.stringify(e), { status: 400 }); }
      const p = pages.shift() || { added: [], modified: [], removed: [], next_cursor: body.cursor || 'c0', has_more: false };
      return ok({ accounts: [], transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE', request_id: 'r', ...p });
    }
    if (path === '/item/remove') return ok({ request_id: 'r' });
    return new Response('{}', { status: 404 });
  };
  srv = await startServer();
  admin = makeUser('Ada'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Birch Hall', property_type: 'multifamily', address_line1: '1 Birch', city: 'Troy', state: 'NY' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '2', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2026-01-01', end_date: '2030-12-31', rent_cents: 120000 });
  const cash = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'cash'").get().id;
  bank = R.create(adm, 'bank_accounts', { name: 'Birch operating', institution: 'First Test Bank', last4: '1111', property_id: P.id, gl_account_id: cash });
  bank2 = R.create(adm, 'bank_accounts', { name: 'Birch reserve', property_id: P.id, gl_account_id: cash });
  acct = makeUser('Acy');
  staff.assign(adm, acct.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'accountant'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acct.user.id, P.id);
  leasingU = makeUser('Lee');
  staff.assign(adm, leasingU.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'leasing_agent'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(leasingU.user.id, P.id);
  tenantU = makeUser('Tom');
});
test.after(() => { srv.close(); for (const k of Object.keys(KEYS)) delete process.env[k]; });

test('tokens are sealed with AES-GCM and tampering is caught', () => {
  const s = F.seal('access-sandbox-abc');
  assert.doesNotMatch(s, /access-sandbox/);
  assert.equal(F.open(s), 'access-sandbox-abc');
  const bad = s.slice(0, -2) + (s.at(-2) === 'A' ? 'B' : 'A') + s.slice(-1);
  assert.notEqual(bad, s);
  assert.throws(() => F.open(bad));
  assert.equal(F.open(F.seal('x', { BANK_FEED_KEY: 'a'.repeat(64) }), { BANK_FEED_KEY: 'a'.repeat(64) }), 'x');
});

test('connect on Plaid\'s page; the account with matching last 4 is picked and lines sync once', async () => {
  // A CSV line already on file: the feed starts the day after it.
  accounting.importBankCsv(bank.id, `Date,Description,Amount\n${day(-20)},Old deposit,500.00\n`);
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 120000, method: 'check', status: 'succeeded', received_on: day(-2) });
  const a = client(srv.base, acct.token);
  let page = (await a(`/app/bank_accounts/${bank.id}/reconcile`)).text;
  assert.match(page, /Connect to the bank/);
  let res = await a(`/app/bank_accounts/${bank.id}/feed/connect`, { method: 'POST' });
  assert.equal(res.status, 303);
  assert.match(loc(res), /^https:\/\/secure\.plaid\.com\/hl\//);
  const create = calls.find((c) => c.url.endsWith('/link/token/create')).body;
  assert.deepEqual(create.products, ['transactions']);
  assert.match(create.hosted_link.completion_redirect_uri, new RegExp(`/app/bank_accounts/${bank.id}/feed/return$`));
  assert.match(res.headers.get('content-security-policy') || '', /form-action[^;]*https:\/\/\*\.plaid\.com/);

  accounts = [{ id: 'acc_sav', name: 'Savings', mask: '2222', type: 'depository' }, { id: 'acc_chk', name: 'Checking', mask: '1111', type: 'depository' }, { id: 'acc_cc', name: 'Card', mask: '9999', type: 'credit' }];
  pages = [
    { added: [tx('t1', -1200, day(-1)), tx('t2', 85.5, day(-1), { merchant_name: 'Ace Hardware', check_number: '1042' }), tx('t3', 10, day(-1), { pending: true }), tx('t4', -50, day(-1), { account_id: 'acc_sav' }), tx('t0', -75, day(-25))], modified: [], removed: [], next_cursor: 'c1', has_more: true },
    { added: [tx('t5', 30, day(0))], modified: [], removed: [], next_cursor: 'c2', has_more: false },
  ];
  res = await a(`/app/bank_accounts/${bank.id}/feed/return`);
  assert.match(loc(res), /Connected to Checking ····1111\. Bank feed: 3 new lines; 1 matched automatically/);
  const c = F.connectionFor(bank.id);
  assert.equal(c.status, 'active');
  assert.equal(c.cursor, 'c2');
  assert.equal(c.start_on, day(-19));
  const secret = db.prepare('SELECT access_token_enc FROM bank_feed_secrets WHERE connection_id = ?').get(c.id).access_token_enc;
  assert.doesNotMatch(secret, /access-sandbox/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE (after_json LIKE '%access-sandbox%' OR after_json LIKE '%v1.%') AND entity_type LIKE 'bank_feed%'").get().n, 0, 'the token never enters the audit trail');
  const L = lines(bank.id);
  assert.deepEqual(L.map((l) => l.amount_cents), [50000, 120000, -8550, -3000]);
  const hw = L.find((l) => l.amount_cents === -8550);
  assert.equal(hw.description, 'Ace Hardware');
  assert.equal(hw.reference, '1042');
  assert.equal(L.find((l) => l.amount_cents === 120000).status, 'matched', 'the rent deposit matched the payment');
  assert.ok(balanced());

  // Syncing again with nothing new adds nothing.
  res = await a(`/app/bank_accounts/${bank.id}/feed/sync`, { method: 'POST' });
  assert.match(loc(res), /0 new lines/);
  assert.equal(calls.filter((x) => x.url.endsWith('/transactions/sync')).at(-1).body.cursor, 'c2');
  page = (await a(`/app/bank_accounts/${bank.id}/reconcile`)).text;
  assert.match(page, /First Test Bank/);
  assert.match(page, /Checking ····1111/);
  assert.doesNotMatch(page, /access-sandbox/);
});

test('changes and removals skip matched lines; a sign-in request asks for Reconnect', async () => {
  const a = client(srv.base, acct.token);
  pages = [{ added: [], modified: [tx('t2', 90, day(-1), { merchant_name: 'Ace Hardware' }), tx('t1', -999, day(-1))], removed: [{ transaction_id: 't5', account_id: 'acc_chk' }], next_cursor: 'c3', has_more: false }];
  const out = await F.sync(bank);
  assert.equal(out.changed, 1, 'the matched rent line is not changed');
  assert.equal(out.removed, 1);
  assert.deepEqual(lines(bank.id).map((l) => l.amount_cents), [50000, 120000, -9000]);

  syncError = { error_code: 'ITEM_LOGIN_REQUIRED', error_message: 'login required' };
  const res = await a(`/app/bank_accounts/${bank.id}/feed/sync`, { method: 'POST' });
  assert.match(loc(res), /sign in again/);
  assert.equal(F.connectionFor(bank.id).status, 'needs_login');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'bank_feed'").get(acct.user.id), 'whoever connected it hears');
  assert.match((await a(`/app/bank_accounts/${bank.id}/reconcile`)).text, /Reconnect/);
  calls.length = 0;
  await a(`/app/bank_accounts/${bank.id}/feed/connect`, { method: 'POST' });
  const upd = calls.find((c) => c.url.endsWith('/link/token/create')).body;
  assert.equal(upd.access_token, 'access-sandbox-SECRET', 'update mode sends the stored token');
  assert.equal(upd.products, undefined);
  const r2 = await a(`/app/bank_accounts/${bank.id}/feed/return`);
  assert.match(loc(r2), /Bank feed: 0 new lines/);
  assert.equal(F.connectionFor(bank.id).status, 'active');

  // Disconnect keeps the lines and forgets the token.
  const cid = F.connectionFor(bank.id).id;
  assert.match(loc(await a(`/app/bank_accounts/${bank.id}/feed/disconnect`, { method: 'POST' })), /Lines already imported stay/);
  assert.ok(calls.some((c) => c.url.endsWith('/item/remove')));
  assert.equal(F.connectionFor(bank.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bank_feed_secrets WHERE connection_id = ?').get(cid).n, 0);
  assert.equal(lines(bank.id).length, 3);
});

test('several accounts and no last 4: staff choose; roles and no keys', async () => {
  const a = client(srv.base, admin.token);
  accounts = [{ id: 'acc_sav', name: 'Savings', mask: '2222' }, { id: 'acc_chk', name: 'Checking', mask: '1111' }];
  await a(`/app/bank_accounts/${bank2.id}/feed/connect`, { method: 'POST' });
  assert.match(loc(await a(`/app/bank_accounts/${bank2.id}/feed/return`)), /Choose which account/);
  assert.match((await a(`/app/bank_accounts/${bank2.id}/reconcile`)).text, /Savings ····2222/);
  assert.match(loc(await a(`/app/bank_accounts/${bank2.id}/feed/account`, { method: 'POST', form: { account_id: 'nope' } })), /Choose one of the accounts/);
  pages = [{ added: [tx('s1', -40, day(0), { account_id: 'acc_sav' })], modified: [], removed: [], next_cursor: 's1', has_more: false }];
  assert.match(loc(await a(`/app/bank_accounts/${bank2.id}/feed/account`, { method: 'POST', form: { account_id: 'acc_sav' } })), /Connected to Savings ····2222\. Bank feed: 1 new line;/);
  assert.equal(F.connectionFor(bank2.id).start_on, null, 'no lines on file: everything the bank sends');

  // Nightly job syncs connected accounts.
  pages = [{ added: [tx('s2', -10, day(0), { account_id: 'acc_sav' })], modified: [], removed: [], next_cursor: 's2', has_more: false }];
  assert.deepEqual(await F.daily(), { accounts: 1, ok: 1, failed: 0, added: 1 });

  for (const u of [leasingU, tenantU]) {
    const c = client(srv.base, u.token);
    assert.equal((await c(`/app/bank_accounts/${bank2.id}/feed/sync`, { method: 'POST' })).status, 404);
    assert.equal((await c(`/app/bank_accounts/${bank2.id}/feed/connect`, { method: 'POST' })).status, 404);
  }

  for (const k of Object.keys(KEYS)) delete process.env[k];
  try {
    assert.equal(await F.daily(), 'off');
    assert.match((await a(`/app/bank_accounts/${bank.id}/reconcile`)).text, /Live bank feeds are not set up/);
    assert.match(loc(await a(`/app/bank_accounts/${bank.id}/feed/connect`, { method: 'POST' })), /not set up on this server/);
    assert.match((await a('/app/integrations')).text, /Bank feeds[\s\S]*PLAID_CLIENT_ID/);
  } finally { Object.assign(process.env, KEYS); }
});
