'use strict';
// Live sync of an entity's books to Xero (an adapter; the shared flow is in
// lib/acct-sync). Off until XERO_CLIENT_ID and XERO_CLIENT_SECRET are set; the
// file exports (lib/acct-export) work either way.
// - Sign-in on Xero's page. Xero does not return the organisation with the
//   code, so after the sign-in we ask Xero which organisations the app may
//   use and take the one just chosen (the most recently authorised).
// - Scopes: XERO_SCOPES if set, otherwise offline access plus manual journals
//   and reading the chart of accounts. Xero has been moving apps to narrower
//   scopes; set XERO_SCOPES to what the app's Xero settings page lists.
// - Each entry becomes one posted manual journal (amounts signed: debits
//   positive, credits negative; no tax) sent with an Idempotency-Key, so a
//   repeated call does not make a second one.
// - Accounts Receivable and Accounts Payable (Xero system accounts) are not
//   offered, so contact balances in Xero stay right; accounts without a code
//   cannot be used in a manual journal and are not offered either.
// - Xero allows about 60 calls a minute per organisation, so a sync sends at
//   most 50 entries and stops politely at the limit; the rest go next time.

const { make } = require('./acct-sync');

const API = 'https://api.xero.com';
const NOT_OFFERED = new Set(['DEBTORS', 'CREDITORS']);
const DEFAULT_SCOPES = 'offline_access accounting.transactions accounting.settings.read';

function message(data, status) {
  const v = (data.Elements || []).flatMap((el) => el.ValidationErrors || []).map((x) => x.Message).filter(Boolean);
  return v.length ? v.join('; ') : String(data.Detail || data.Message || data.Title || `error ${status}`);
}

const X = make({
  id: 'xero', label: 'Xero', product: 'Xero', envId: 'XERO_CLIENT_ID', envSecret: 'XERO_CLIENT_SECRET', batch: 50,
  authUrl: 'https://login.xero.com/identity/connect/authorize',
  tokenUrl: 'https://identity.xero.com/connect/token',
  scope: (env) => String(env.XERO_SCOPES || DEFAULT_SCOPES).trim(),
  /** Which organisation was chosen: the one already linked if it is still there, else the newest authorised. */
  async remoteAfterToken({ fetch, token, current }) {
    const res = await fetch(`${API}/connections`, { method: 'GET', signal: AbortSignal.timeout(30000), headers: { accept: 'application/json', authorization: `Bearer ${token}` } });
    const list = await res.json().catch(() => []);
    if (!res.ok || !Array.isArray(list)) return null;
    const orgs = list.filter((t) => !t.tenantType || t.tenantType === 'ORGANISATION');
    if (current) {
      const same = orgs.find((t) => t.tenantId === current);
      if (!same) throw Object.assign(new Error('That is a different Xero organisation from the one these books were connected to. Disconnect first to change organisation.'), { status: 400 });
      return { id: same.tenantId, name: same.tenantName };
    }
    const t = orgs.sort((a, b) => String(b.updatedDateUtc || b.createdDateUtc || '').localeCompare(String(a.updatedDateUtc || a.createdDateUtc || '')))[0];
    return t ? { id: t.tenantId, name: t.tenantName } : null;
  },
  url: (env, c, path) => `${API}/api.xro/2.0${path}`,
  headers: (c) => ({ 'xero-tenant-id': c.remote_id }),
  fault: (res, data) => (res.ok ? null : message(data, res.status)),
  offered: (a) => !NOT_OFFERED.has(a.system) && Boolean(a.number),
  async readAccounts(api) {
    const data = await api('GET', '/Accounts');
    const accounts = (data.Accounts || []).filter((a) => a.Status !== 'ARCHIVED')
      .map((a) => ({ id: String(a.AccountID), name: String(a.Name || ''), number: String(a.Code || ''), type: String(a.Type || ''), system: String(a.SystemAccount || '') }));
    const org = await api('GET', '/Organisation').catch(() => null);
    return { accounts, company: org && org.Organisations && org.Organisations[0] ? String(org.Organisations[0].Name || '') : null };
  },
  journal: (e, lines) => ({
    Narration: `TR-${e.id} ${e.memo || ''}`.replace(/\s+/g, ' ').trim().slice(0, 4000), Date: e.entry_date, Status: 'POSTED', LineAmountTypes: 'NoTax',
    JournalLines: lines.map((l) => ({ LineAmount: Number(((l.debit_cents ? l.debit_cents : -l.credit_cents) / 100).toFixed(2)), AccountCode: l.remote.number, Description: l.text })),
  }),
  async post(api, body, key) {
    const data = await api('PUT', '/ManualJournals', { ManualJournals: [body] }, { 'Idempotency-Key': key });
    const j = (data.ManualJournals || [])[0] || {};
    return j.ManualJournalID;
  },
  revoke: ({ fetch, basic, token }) => fetch('https://identity.xero.com/connect/revocation', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', authorization: basic }, body: new URLSearchParams({ token }).toString() }),
});

module.exports = { ...X, NOT_OFFERED };
