'use strict';
// Live sync to Xero against a fake Xero: sign-in with state, the organisation
// found after the sign-in, tokens stored encrypted, accounts matched by code,
// each entry sent once as a balanced manual journal with an idempotency key,
// failures retried, the per-minute limit, roles, disconnect.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const X = require('../lib/xero');
const Q = require('../lib/qbo');

const { db } = store;
const year = new Date().getUTCFullYear();
let srv; let admin; let adm; let O; let P; let lease; let mgr;
const calls = [];
const posted = [];
let tokenN = 0; let rejectNarr = null; let limited = false; let orgs;

function fakeXero() {
  X.adapter.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push(`${opts.method || 'GET'} ${u.host}${u.pathname}`);
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (u.host === 'identity.xero.com' && u.pathname === '/connect/token') {
      assert.match(opts.headers.authorization, /^Basic /);
      tokenN++;
      return json(200, { access_token: `xacc-${tokenN}`, refresh_token: `xref-${tokenN}`, expires_in: 1800 });
    }
    if (u.pathname === '/connect/revocation') return json(200, {});
    assert.match(opts.headers.authorization, /^Bearer xacc-\d+$/);
    if (u.pathname === '/connections') return json(200, orgs);
    assert.equal(opts.headers['xero-tenant-id'], 'org-new');
    if (u.pathname.endsWith('/Accounts')) return json(200, { Accounts: [
      { AccountID: 'a-bank', Code: '1000', Name: 'Operating', Type: 'BANK', Status: 'ACTIVE' },
      { AccountID: 'a-ar', Code: '610', Name: 'Accounts Receivable', Type: 'CURRENT', SystemAccount: 'DEBTORS', Status: 'ACTIVE' },
      { AccountID: 'a-tr', Code: '620', Name: 'Tenant receivables', Type: 'CURRENT', Status: 'ACTIVE' },
      { AccountID: 'a-nocode', Code: '', Name: 'No code', Type: 'CURRENT', Status: 'ACTIVE' },
      { AccountID: 'a-rent', Code: '200', Name: 'Rent income', Type: 'REVENUE', Status: 'ACTIVE' },
      { AccountID: 'a-old', Code: '999', Name: 'Old', Type: 'EXPENSE', Status: 'ARCHIVED' },
    ] });
    if (u.pathname.endsWith('/Organisation')) return json(200, { Organisations: [{ Name: 'Kiwi Court Ltd' }] });
    if (u.pathname.endsWith('/ManualJournals')) {
      if (limited) return json(429, {});
      const b = JSON.parse(opts.body).ManualJournals[0];
      if (rejectNarr && b.Narration.startsWith(rejectNarr)) return json(400, { ErrorNumber: 10, Type: 'ValidationException', Message: 'A validation exception occurred', Elements: [{ ValidationErrors: [{ Message: 'Account code 620 has been archived' }] }] });
      posted.push({ body: b, key: opts.headers['Idempotency-Key'] });
      return json(200, { ManualJournals: [{ ManualJournalID: `mj-${posted.length}` }] });
    }
    return json(404, {});
  };
}

test.before(async () => {
  process.env.XERO_CLIENT_ID = 'test-xero-client';
  process.env.XERO_CLIENT_SECRET = 'test-xero-secret';
  fakeXero();
  orgs = [
    { tenantId: 'org-old', tenantType: 'ORGANISATION', tenantName: 'Other Ltd', updatedDateUtc: '2026-01-01T00:00:00' },
    { tenantId: 'org-new', tenantType: 'ORGANISATION', tenantName: 'Kiwi Court', updatedDateUtc: '2026-12-01T00:00:00' },
  ];
  srv = await startServer();
  admin = makeUser('Xia'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  O = R.create(adm, 'owners', { name: 'Kiwi Court LLC', entity_type: 'llc', currency: 'USD' });
  P = R.create(adm, 'properties', { name: 'Kiwi Court', property_type: 'multifamily', address_line1: '3 Ledger Rd', city: 'Troy', state: 'NY' });
  R.setPropertyOwner(adm, P.id, { owner_id: O.id, ownership_pct: 100 });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '2', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: `${year}-01-01`, end_date: `${year}-12-31`, rent_cents: 185050 });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 185050, due_date: `${year}-01-01`, period: `${year}-01` });
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 185050, method: 'check', received_on: `${year}-01-04` });
  mgr = makeUser('Mara'); R.grantRole(mgr.user.id, 'property_manager');
});
test.after(() => { srv.close(); delete process.env.XERO_CLIENT_ID; delete process.env.XERO_CLIENT_SECRET; });

test('connect Xero, match by code, send balanced manual journals once, retry, stop at the limit', async () => {
  const a = client(srv.base, admin.token);
  const page = await a(`/app/accounting/books/${O.id}/export?target=xero`);
  assert.match(page.text, /Live sync with Xero/);
  assert.match(page.text, /Connect Xero/);
  const go = await a(`/app/accounting/books/${O.id}/xero/connect`, { method: 'POST', form: {} });
  assert.equal(go.status, 303);
  const to = new URL(go.headers.get('location'));
  assert.equal(to.host, 'login.xero.com');
  assert.match(to.searchParams.get('scope'), /offline_access/);
  assert.equal(to.searchParams.get('redirect_uri').endsWith('/app/accounting/sync/xero/callback'), true);
  const state = to.searchParams.get('state');
  assert.equal((await a('/app/accounting/sync/xero/callback?state=nope&code=x')).status, 400);
  // A QuickBooks state is not a Xero state.
  assert.equal((await a(`/app/accounting/sync/qbo/callback?state=${state}&code=x&realmId=1`)).status, 400);
  const back = await a(`/app/accounting/sync/xero/callback?state=${state}&code=abc`);
  assert.equal(back.status, 303);
  assert.match(decodeURIComponent(back.headers.get('location')), /Connected/);
  const c = X.forOwner(O.id);
  assert.equal(c.status, 'active');
  assert.equal(c.remote_id, 'org-new');
  assert.equal(c.company_name, 'Kiwi Court Ltd');
  assert.equal(Q.forOwner(O.id), null);
  const s = db.prepare('SELECT * FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
  assert.doesNotMatch(s.refresh_enc + s.access_enc, /xref-1|xacc-1/);
  // Matched by code (1000) and name (Rent income); system and code-less accounts are not offered.
  const offered = X.offered(c).map((x) => x.id);
  assert.ok(!offered.includes('a-ar') && !offered.includes('a-nocode') && !offered.includes('a-old'));
  const by = (code) => X.mapping(c).find((m) => m.account.code === code);
  assert.equal(by('1000').match.remote_id, 'a-bank');
  assert.equal(by('4000').match.remote_id, 'a-rent');
  assert.equal(by('1100').match, null);
  const ar = by('1100').account.id;
  assert.match(decodeURIComponent((await a(`/app/accounting/books/${O.id}/xero/map`, { method: 'POST', form: { gl_account_id: ar, remote_id: 'a-ar' } })).headers.get('location')), /Choose one of the Xero accounts/);
  assert.equal((await X.sync(X.get(c.id))).waiting_for_accounts, 2);
  await a(`/app/accounting/books/${O.id}/xero/map`, { method: 'POST', form: { gl_account_id: ar, remote_id: 'a-tr' } });
  const first = await a(`/app/accounting/books/${O.id}/xero/sync`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(first.headers.get('location')), /Sent 2/);
  assert.equal(posted.length, 2);
  for (const p of posted) {
    assert.equal(p.body.JournalLines.reduce((t, l) => t + Math.round(l.LineAmount * 100), 0), 0);
    assert.ok(p.body.JournalLines.every((l) => /^\d+$/.test(l.AccountCode)));
    assert.equal(p.body.Status, 'POSTED');
    assert.match(p.body.Narration, /^TR-\d+/);
    assert.match(p.key, /^tr-\d+-\d+$/);
    assert.match(p.body.JournalLines[0].Description, /Kiwi Court/);
  }
  assert.ok(posted.some((p) => p.body.JournalLines.some((l) => l.LineAmount === 1850.5)));
  assert.equal((await X.sync(X.get(c.id))).sent, 0);
  // A rejection is recorded with Xero's reason, then retried.
  const ch = accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 185050, due_date: `${year}-02-01`, period: `${year}-02` });
  const eid = db.prepare("SELECT id FROM journal_entries WHERE source_type = 'charge' AND source_id = ?").get(ch).id;
  rejectNarr = `TR-${eid} `;
  assert.equal((await X.sync(X.get(c.id))).failed, 1);
  assert.match((await a(`/app/accounting/books/${O.id}/export?target=xero`)).text, /Account code 620 has been archived/);
  rejectNarr = null;
  // At Xero's per-minute limit the sync stops without marking anything failed.
  limited = true;
  const stop = await X.sync(X.get(c.id));
  assert.equal(stop.failed, 0);
  assert.match(stop.stopped, /limit/);
  limited = false;
  assert.equal((await X.sync(X.get(c.id))).sent, 1);
  assert.deepEqual(X.counts(X.get(c.id)), { total: 3, sent: 3, failed: 0, waiting: 0 });
});

test('reconnecting to another organisation is refused; managers get 403; disconnect forgets the tokens', async () => {
  const a = client(srv.base, admin.token);
  const c = X.forOwner(O.id);
  db.prepare("UPDATE accounting_connections SET status = 'needs_login' WHERE id = ?").run(c.id);
  assert.match((await a(`/app/accounting/books/${O.id}/export?target=xero`)).text, /Reconnect/);
  const go = await a(`/app/accounting/books/${O.id}/xero/connect`, { method: 'POST', form: {} });
  const state = new URL(go.headers.get('location')).searchParams.get('state');
  orgs = [{ tenantId: 'org-old', tenantType: 'ORGANISATION', tenantName: 'Other Ltd' }];
  const back = await a(`/app/accounting/sync/xero/callback?state=${state}&code=abc`);
  assert.match(decodeURIComponent(back.headers.get('location')), /different Xero organisation/);
  assert.equal(X.get(c.id).remote_id, 'org-new');
  const m = client(srv.base, mgr.token);
  assert.equal((await m(`/app/accounting/books/${O.id}/xero/sync`, { method: 'POST', form: {} })).status, 403);
  const out = await a(`/app/accounting/books/${O.id}/xero/disconnect`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(out.headers.get('location')), /Disconnected/);
  assert.ok(calls.some((x) => x.endsWith('/connect/revocation')));
  assert.equal(X.forOwner(O.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id).n, 0);
  delete process.env.XERO_CLIENT_ID;
  assert.match((await a(`/app/accounting/books/${O.id}/export?target=xero`)).text, /XERO_CLIENT_ID/);
  process.env.XERO_CLIENT_ID = 'test-xero-client';
});
