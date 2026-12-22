'use strict';
// Live sync of an entity's books to QuickBooks Online (an adapter; the shared
// flow is in lib/acct-sync). Off until QBO_CLIENT_ID and QBO_CLIENT_SECRET are
// set (QBO_ENV: sandbox by default, or production); the file exports
// (lib/acct-export) work either way.
// - Sign-in on Intuit's page, accounting scope only; Intuit returns the
//   company id (realmId) with the code.
// - QuickBooks needs a customer or vendor on every Accounts Receivable /
//   Accounts Payable line, so those QuickBooks accounts are not offered: map
//   receivables and payables to an "Other Current Assets" / "Other Current
//   Liabilities" account there.
// - Each entry becomes one QuickBooks journal entry with a request id, so a
//   repeated call does not make a second one.

const { make } = require('./acct-sync');

const MINOR = '75';
const NOT_OFFERED = new Set(['Accounts Receivable', 'Accounts Payable']);
const apiBase = (env = process.env) => (env.QBO_ENV === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');

const Q = make({
  id: 'qbo', label: 'QuickBooks', product: 'QuickBooks Online', envId: 'QBO_CLIENT_ID', envSecret: 'QBO_CLIENT_SECRET', batch: 200,
  authUrl: 'https://appcenter.intuit.com/connect/oauth2',
  tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
  scope: () => 'com.intuit.quickbooks.accounting',
  remoteFromQuery: (q) => (/^\d{1,30}$/.test(String(q.realmId || '')) ? String(q.realmId) : null),
  url: (env, c, path) => `${apiBase(env)}/v3/company/${encodeURIComponent(c.remote_id)}${path}`,
  headers: () => ({}),
  fault: (res, data) => {
    if (res.ok && !data.Fault) return null;
    const e = (data.Fault && data.Fault.Error && data.Fault.Error[0]) || {};
    return String(e.Detail || e.Message || `error ${res.status}`);
  },
  offered: (a) => !NOT_OFFERED.has(a.type),
  async readAccounts(api, c) {
    const data = await api('GET', `/query?query=${encodeURIComponent('select * from Account maxresults 1000')}&minorversion=${MINOR}`);
    const accounts = ((data.QueryResponse && data.QueryResponse.Account) || []).filter((a) => a.Active !== false)
      .map((a) => ({ id: String(a.Id), name: String(a.FullyQualifiedName || a.Name || ''), number: String(a.AcctNum || ''), type: String(a.AccountType || '') }));
    const info = await api('GET', `/companyinfo/${encodeURIComponent(c.remote_id)}?minorversion=${MINOR}`).catch(() => null);
    return { accounts, company: info && info.CompanyInfo ? String(info.CompanyInfo.CompanyName || '') : null };
  },
  journal: (e, lines) => ({
    TxnDate: e.entry_date, DocNumber: `TR-${e.id}`.slice(0, 21), PrivateNote: `${e.memo || ''} (entry #${e.id})`.replace(/\s+/g, ' ').trim().slice(0, 4000),
    Line: lines.map((l) => ({
      DetailType: 'JournalEntryLineDetail', Amount: Number(((l.debit_cents || l.credit_cents) / 100).toFixed(2)), Description: l.text,
      JournalEntryLineDetail: { PostingType: l.debit_cents ? 'Debit' : 'Credit', AccountRef: { value: l.remote.id } },
    })),
  }),
  async post(api, body, key) {
    const data = await api('POST', `/journalentry?minorversion=${MINOR}&requestid=${encodeURIComponent(key)}`, body);
    return data.JournalEntry && data.JournalEntry.Id;
  },
  revoke: ({ fetch, basic, token }) => fetch('https://developer.api.intuit.com/v2/oauth2/tokens/revoke', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json', 'content-type': 'application/json', authorization: basic }, body: JSON.stringify({ token }) }),
});

module.exports = { ...Q, NOT_OFFERED };
