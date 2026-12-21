'use strict';
// Live sync to QuickBooks Online against a fake Intuit: sign-in with state,
// tokens stored encrypted and renewed, accounts matched, each journal entry
// sent once and balanced, failures retried, sign-in problems, roles.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const Q = require('../lib/qbo');

const { db } = store;
const year = new Date().getUTCFullYear();
let srv; let admin; let adm; let O; let P; let lease; let mgr;
const calls = [];
const posted = [];
let tokenN = 0; let refreshFails = false; let rejectDoc = null; let clock = Date.now();

function fakeIntuit() {
  Q.adapter.now = () => clock;
  Q.adapter.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push(`${opts.method || 'GET'} ${u.host}${u.pathname}`);
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (u.pathname.endsWith('/tokens/bearer')) {
      assert.match(opts.headers.authorization, /^Basic /);
      const f = new URLSearchParams(opts.body);
      if (f.get('grant_type') === 'refresh_token' && refreshFails) return json(400, { error: 'invalid_grant' });
      tokenN++;
      return json(200, { access_token: `acc-${tokenN}`, refresh_token: `ref-${tokenN}`, expires_in: 3600 });
    }
    if (u.pathname.endsWith('/tokens/revoke')) return json(200, {});
    assert.match(opts.headers.authorization, /^Bearer acc-\d+$/);
    if (u.pathname.endsWith('/query')) return json(200, { QueryResponse: { Account: [
      { Id: '35', Name: 'Checking', AcctNum: '1000', AccountType: 'Bank' },
      { Id: '84', Name: 'Accounts Receivable (A/R)', AccountType: 'Accounts Receivable' },
      { Id: '90', Name: 'Tenant receivables', AccountType: 'Other Current Asset' },
      { Id: '79', Name: 'Rent income', AccountType: 'Income' },
    ] } });
    if (u.pathname.includes('/companyinfo/')) return json(200, { CompanyInfo: { CompanyName: 'Sync Street LLC (QB)' } });
    if (u.pathname.endsWith('/journalentry')) {
      const b = JSON.parse(opts.body);
      if (b.DocNumber === rejectDoc) return json(400, { Fault: { Error: [{ Message: 'Invalid', Detail: 'Account is inactive' }] } });
      posted.push({ body: b, requestid: u.searchParams.get('requestid') });
      return json(200, { JournalEntry: { Id: String(1000 + posted.length) } });
    }
    return json(404, {});
  };
}

test.before(async () => {
  process.env.QBO_CLIENT_ID = 'test-client';
  process.env.QBO_CLIENT_SECRET = 'test-secret-for-sync';
  fakeIntuit();
  srv = await startServer();
  admin = makeUser('Quinn'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  O = R.create(adm, 'owners', { name: 'Sync Street LLC', entity_type: 'llc', currency: 'USD' });
  P = R.create(adm, 'properties', { name: 'Sync Court', property_type: 'multifamily', address_line1: '8 Api Way', city: 'Albany', state: 'NY' });
  R.setPropertyOwner(adm, P.id, { owner_id: O.id, ownership_pct: 100 });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '1', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: `${year}-01-01`, end_date: `${year}-12-31`, rent_cents: 210000 });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 210000, due_date: `${year}-01-01`, period: `${year}-01` });
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 210000, method: 'check', received_on: `${year}-01-03` });
  mgr = makeUser('Moss'); R.grantRole(mgr.user.id, 'property_manager');
});
test.after(() => { srv.close(); delete process.env.QBO_CLIENT_ID; delete process.env.QBO_CLIENT_SECRET; });

test('connect, match accounts, send each entry once, retry failures', async () => {
  const a = client(srv.base, admin.token);
  const page = await a(`/app/accounting/books/${O.id}/export?target=qbo`);
  assert.match(page.text, /Connect QuickBooks/);
  const go = await a(`/app/accounting/books/${O.id}/qbo/connect`, { method: 'POST', form: {} });
  assert.equal(go.status, 303);
  const to = new URL(go.headers.get('location'));
  assert.equal(to.host, 'appcenter.intuit.com');
  assert.equal(to.searchParams.get('scope'), 'com.intuit.quickbooks.accounting');
  const state = to.searchParams.get('state');
  assert.ok(state.length > 20);
  // A wrong state is refused.
  assert.equal((await a('/app/accounting/sync/qbo/callback?state=nope&code=x&realmId=1')).status, 400);
  const back = await a(`/app/accounting/sync/qbo/callback?state=${state}&code=abc&realmId=4620816365`);
  assert.equal(back.status, 303);
  assert.match(decodeURIComponent(back.headers.get('location')), /Connected/);
  const c = Q.forOwner(O.id);
  assert.equal(c.status, 'active');
  assert.equal(c.company_name, 'Sync Street LLC (QB)');
  assert.equal(c.oauth_state, null);
  // Tokens are stored encrypted, never as they came.
  const s = db.prepare('SELECT * FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
  assert.doesNotMatch(s.refresh_enc + s.access_enc, /ref-1|acc-1/);
  // Matched by number (1000) and name (Rent income); A/R is not offered.
  const map = Q.mapping(c);
  const by = (code) => map.find((m) => m.account.code === code);
  assert.equal(by('1000').match.remote_id, '35');
  assert.equal(by('4000').match.remote_id, '79');
  assert.equal(by('1100').match, null);
  assert.ok(!Q.remoteAccounts(c).filter((x) => !Q.NOT_OFFERED.has(x.type)).some((x) => x.id === '84'));
  const ar = by('1100').account.id;
  assert.equal((await a(`/app/accounting/books/${O.id}/qbo/map`, { method: 'POST', form: { gl_account_id: ar, remote_id: '84' } })).status, 303);
  assert.equal(Q.mapping(c).find((m) => m.account.id === ar).match, null);
  // Until it is matched, entries using it wait.
  const wait = await Q.sync(Q.get(c.id));
  assert.equal(wait.sent, 0);
  assert.equal(wait.waiting_for_accounts, 2);
  await a(`/app/accounting/books/${O.id}/qbo/map`, { method: 'POST', form: { gl_account_id: ar, remote_id: '90' } });
  rejectDoc = null;
  const first = await a(`/app/accounting/books/${O.id}/qbo/sync`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(first.headers.get('location')), /Sent 2/);
  assert.equal(posted.length, 2);
  for (const p of posted) {
    const dr = p.body.Line.filter((l) => l.JournalEntryLineDetail.PostingType === 'Debit').reduce((t, l) => t + Math.round(l.Amount * 100), 0);
    const cr = p.body.Line.filter((l) => l.JournalEntryLineDetail.PostingType === 'Credit').reduce((t, l) => t + Math.round(l.Amount * 100), 0);
    assert.equal(dr, cr);
    assert.match(p.body.DocNumber, /^TR-\d+$/);
    assert.match(p.requestid, /^tr-\d+-\d+$/);
    assert.match(p.body.Line[0].Description, /Sync Court/);
  }
  // Nothing is sent twice.
  assert.equal((await Q.sync(Q.get(c.id))).sent, 0);
  // A new entry that QuickBooks rejects is recorded, then retried.
  const ch = accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 210000, due_date: `${year}-02-01`, period: `${year}-02` });
  const eid = db.prepare("SELECT id FROM journal_entries WHERE source_type = 'charge' AND source_id = ?").get(ch).id;
  rejectDoc = `TR-${eid}`;
  const bad = await Q.sync(Q.get(c.id));
  assert.equal(bad.failed, 1);
  assert.match((await a(`/app/accounting/books/${O.id}/export?target=qbo`)).text, /Account is inactive/);
  rejectDoc = null;
  assert.equal((await Q.sync(Q.get(c.id))).sent, 1);
  assert.deepEqual(Q.counts(Q.get(c.id)), { total: 3, sent: 3, failed: 0, waiting: 0 });
  // The start date is fixed once entries were sent.
  assert.throws(() => Q.setStart(Q.get(c.id), `${year}-02-01`), /can no longer change/);
});

test('tokens are renewed; a refused renewal asks for the sign-in again', async () => {
  const c = Q.forOwner(O.id);
  const before = tokenN;
  clock += 2 * 3600 * 1000;
  await Q.refreshAccounts(c);
  assert.equal(tokenN, before + 1);
  refreshFails = true;
  clock += 2 * 3600 * 1000;
  await assert.rejects(() => Q.refreshAccounts(Q.get(c.id)), /sign-in/);
  assert.equal(Q.get(c.id).status, 'needs_login');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'accounting_sync'").get(admin.user.id));
  assert.match((await client(srv.base, admin.token)(`/app/accounting/books/${O.id}/export?target=qbo`)).text, /Reconnect/);
  refreshFails = false;
});

test('only managers of every property in the books can change the connection; disconnect forgets the tokens', async () => {
  const m = client(srv.base, mgr.token);
  assert.equal((await m(`/app/accounting/books/${O.id}/qbo/sync`, { method: 'POST', form: {} })).status, 403);
  const a = client(srv.base, admin.token);
  const out = await a(`/app/accounting/books/${O.id}/qbo/disconnect`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(out.headers.get('location')), /Disconnected/);
  assert.ok(calls.some((x) => x.endsWith('/tokens/revoke')));
  assert.equal(Q.forOwner(O.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounting_connection_secrets').get().n, 0);
  // With the keys removed the page says how to turn it on.
  delete process.env.QBO_CLIENT_ID;
  assert.match((await a(`/app/accounting/books/${O.id}/export?target=qbo`)).text, /Not set up on this server/);
  process.env.QBO_CLIENT_ID = 'test-client';
});
