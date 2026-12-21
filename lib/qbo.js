'use strict';
// Live sync of an entity's books to QuickBooks Online (an adapter). Off until
// QBO_CLIENT_ID and QBO_CLIENT_SECRET are set (QBO_ENV: sandbox by default, or
// production); the file exports (lib/acct-export) work either way.
//
// 1. Someone who manages the money of every property in the entity's books
//    presses "Connect QuickBooks". Sign-in happens on Intuit's own page
//    (OAuth 2.0, accounting scope only); Intuit sends them back to
//    /app/accounting/sync/qbo/callback with a one-time code and the company id.
// 2. The tokens are stored encrypted (AES-256-GCM) in their own table, outside
//    the audit trail. The access token lasts about an hour and is renewed with
//    the refresh token, which QuickBooks replaces as it goes.
// 3. Our accounts are matched to the company's accounts by number, then by
//    name; staff choose the rest. QuickBooks needs a customer or vendor on
//    every Accounts Receivable / Accounts Payable line, so those QuickBooks
//    accounts are not offered: map receivables and payables to an "Other
//    Current Assets" / "Other Current Liabilities" account there.
// 4. "Sync now" and the nightly job send each journal entry of the entity's
//    books, from the start date, as one QuickBooks journal entry (number
//    TR-<entry>, the property in each line's description). Each entry is
//    recorded when sent and carries a request id, so it is never sent twice;
//    entries that use an account not matched yet wait.
// 5. If QuickBooks asks for the sign-in again, the connection shows
//    "Reconnect" and whoever connected it is notified.
// Logs show counts only, never tokens or amounts.

const crypto = require('node:crypto');
const { db } = require('../db');
const B = require('./books');

const err = (status, message) => Object.assign(new Error(message), { status });
const adapter = { fetch: (...a) => fetch(...a), now: () => Date.now() };
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const SCOPE = 'com.intuit.quickbooks.accounting';
const MINOR = '75';
const BATCH = 200;
const NOT_OFFERED = new Set(['Accounts Receivable', 'Accounts Payable']);

const enabled = (env = process.env) => Boolean(env.QBO_CLIENT_ID && env.QBO_CLIENT_SECRET);
const apiBase = (env = process.env) => (env.QBO_ENV === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');

// ---------------------------------------------------------------- secrets
function key(env = process.env) {
  if (env.ACCOUNTING_SYNC_KEY) {
    const k = /^[0-9a-f]{64}$/i.test(env.ACCOUNTING_SYNC_KEY) ? Buffer.from(env.ACCOUNTING_SYNC_KEY, 'hex') : Buffer.from(env.ACCOUNTING_SYNC_KEY, 'base64');
    if (k.length === 32) return k;
  }
  if (!env.QBO_CLIENT_SECRET) throw err(500, 'QuickBooks sync is not set up.');
  return Buffer.from(crypto.hkdfSync('sha256', env.QBO_CLIENT_SECRET, 'accounting-sync', 'qbo-token', 32));
}
function seal(text, env) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(env), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}
function open(sealed, env) {
  const [v, iv, tag, body] = String(sealed).split('.');
  if (v !== 'v1') throw err(500, 'Unreadable QuickBooks token.');
  const d = crypto.createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- records
const get = (id) => db.prepare('SELECT * FROM accounting_connections WHERE id = ?').get(id) || null;
const forOwner = (ownerId) => db.prepare("SELECT * FROM accounting_connections WHERE provider = 'qbo' AND owner_id = ? AND status != 'disconnected'").get(ownerId) || null;
const update = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE accounting_connections SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
  return get(id);
};
const remoteAccounts = (c) => { try { return JSON.parse(c.accounts_json || '[]'); } catch { return []; } };
const mapFor = (c) => new Map(db.prepare('SELECT * FROM accounting_account_map WHERE connection_id = ?').all(c.id).map((m) => [m.gl_account_id, m]));
const scopeFor = (c) => B.scope({ propertyIds: db.prepare('SELECT id FROM properties WHERE books_owner_id = ?').all(c.owner_id).map((r) => r.id) });

// ---------------------------------------------------------------- OAuth
/** Starts the sign-in: returns Intuit's page address. */
function startLink(ownerId, { userId, redirectUri, env = process.env }) {
  if (!enabled(env)) throw err(400, 'QuickBooks sync is not set up on this server.');
  let c = forOwner(ownerId);
  if (c && c.status === 'active') throw err(400, 'These books are already connected to QuickBooks.');
  const state = crypto.randomBytes(24).toString('base64url');
  if (c) c = update(c.id, { oauth_state: state });
  else c = get(Number(db.prepare("INSERT INTO accounting_connections (provider, owner_id, oauth_state, created_by, start_on) VALUES ('qbo', ?, ?, ?, ?)").run(ownerId, state, userId || null, `${new Date(adapter.now()).toISOString().slice(0, 4)}-01-01`).lastInsertRowid));
  const q = new URLSearchParams({ client_id: env.QBO_CLIENT_ID, response_type: 'code', scope: SCOPE, redirect_uri: redirectUri, state });
  return { url: `${AUTH_URL}?${q}`, connection: c };
}

async function tokenCall(form, env) {
  const res = await adapter.fetch(TOKEN_URL, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${env.QBO_CLIENT_ID}:${env.QBO_CLIENT_SECRET}`).toString('base64')}` },
    body: new URLSearchParams(form).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(err(res.status === 400 ? 401 : 502, `QuickBooks sign-in failed (${String(data.error || res.status).slice(0, 60)}).`), { code: data.error || '' });
  return data;
}
function keepTokens(c, t, env) {
  const expires = adapter.now() + Math.max(60, Number(t.expires_in) || 3600) * 1000;
  db.prepare(`INSERT INTO accounting_connection_secrets (connection_id, refresh_enc, access_enc, access_expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (connection_id) DO UPDATE SET refresh_enc = excluded.refresh_enc, access_enc = excluded.access_enc, access_expires_at = excluded.access_expires_at`)
    .run(c.id, seal(t.refresh_token, env), seal(t.access_token, env), expires);
}

/** The return from Intuit: checks the state, keeps the tokens, reads the company and its accounts. */
async function finishLink({ state, code, realmId, redirectUri, env = process.env }) {
  const c = state ? db.prepare("SELECT * FROM accounting_connections WHERE provider = 'qbo' AND oauth_state = ? AND status != 'disconnected'").get(String(state)) : null;
  if (!c) throw err(400, 'This QuickBooks sign-in has expired or was not started here. Start again.');
  if (!code || !/^\d{1,30}$/.test(String(realmId || ''))) throw err(400, 'QuickBooks did not finish the sign-in. Start again when you are ready.');
  if (c.remote_id && c.remote_id !== String(realmId)) throw err(400, 'That is a different QuickBooks company from the one these books were connected to. Disconnect first to change company.');
  const t = await tokenCall({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri }, env);
  keepTokens(c, t, env);
  update(c.id, { remote_id: String(realmId), oauth_state: null, status: 'active', last_error: null });
  await refreshAccounts(get(c.id), { env });
  return get(c.id);
}

async function accessToken(c, env) {
  const s = db.prepare('SELECT * FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
  if (!s) throw err(401, 'Connect QuickBooks again.');
  if (s.access_enc && s.access_expires_at > adapter.now() + 60000) return open(s.access_enc, env);
  try {
    const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: open(s.refresh_enc, env) }, env);
    keepTokens(c, t, env);
    return t.access_token;
  } catch (e) {
    if (e.status === 401) needsLogin(c);
    throw e;
  }
}

function needsLogin(c) {
  update(c.id, { status: 'needs_login', last_error: 'QuickBooks asked for the sign-in again.' });
  if (c.created_by) {
    const o = db.prepare('SELECT name FROM owners WHERE id = ?').get(c.owner_id);
    require('./notify').notify(c.created_by, { kind: 'accounting_sync', title: 'Reconnect QuickBooks', body: `QuickBooks asked for the sign-in again for ${o ? o.name : 'an entity'}'s books. Nothing is sent until it is reconnected.`, link: `/app/accounting/books/${c.owner_id}/export?target=qbo`, dedupeKey: `qbo-login:${c.id}:${new Date(adapter.now()).toISOString().slice(0, 10)}` });
  }
}

async function api(c, method, path, body, env) {
  const token = await accessToken(c, env);
  const res = await adapter.fetch(`${apiBase(env)}/v3/company/${encodeURIComponent(c.remote_id)}${path}`, {
    method, signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { needsLogin(c); throw err(401, 'QuickBooks asked for the sign-in again.'); }
  if (!res.ok || data.Fault) {
    const e = (data.Fault && data.Fault.Error && data.Fault.Error[0]) || {};
    throw err(res.status >= 500 ? 502 : 400, `QuickBooks said: ${String(e.Detail || e.Message || `error ${res.status}`).slice(0, 240)}`);
  }
  return data;
}

// ---------------------------------------------------------------- accounts
/** Reads the company's accounts and matches ours by number, then by full name. */
async function refreshAccounts(c, { env = process.env } = {}) {
  const q = encodeURIComponent('select * from Account maxresults 1000');
  const data = await api(c, 'GET', `/query?query=${q}&minorversion=${MINOR}`, null, env);
  const accts = ((data.QueryResponse && data.QueryResponse.Account) || []).filter((a) => a.Active !== false)
    .map((a) => ({ id: String(a.Id), name: String(a.FullyQualifiedName || a.Name || '').slice(0, 200), number: String(a.AcctNum || ''), type: String(a.AccountType || '') }));
  const info = await api(c, 'GET', `/companyinfo/${encodeURIComponent(c.remote_id)}?minorversion=${MINOR}`, null, env).catch(() => null);
  const company = info && info.CompanyInfo ? String(info.CompanyInfo.CompanyName || '').slice(0, 120) : c.company_name;
  update(c.id, { accounts_json: JSON.stringify(accts), company_name: company || null });
  const offered = accts.filter((a) => !NOT_OFFERED.has(a.type));
  const have = mapFor(c);
  const ins = db.prepare('INSERT OR IGNORE INTO accounting_account_map (connection_id, gl_account_id, remote_id, remote_name) VALUES (?, ?, ?, ?)');
  let matched = 0;
  for (const g of db.prepare('SELECT * FROM gl_accounts').all()) {
    if (have.has(g.id)) continue;
    const hit = offered.find((a) => a.number && a.number === String(g.code)) || offered.find((a) => a.name.toLowerCase() === String(g.name).toLowerCase());
    if (hit) { ins.run(c.id, g.id, hit.id, hit.name); matched++; }
  }
  return { accounts: accts.length, matched };
}

/** Our accounts used by these books (or active), each with its match. */
function mapping(c) {
  const s = scopeFor(c);
  const used = new Set(db.prepare(`SELECT DISTINCT l.account_id AS id FROM journal_lines l WHERE ${s.sql}`).all(...s.params).map((r) => r.id));
  const m = mapFor(c);
  return db.prepare('SELECT * FROM gl_accounts ORDER BY code').all().filter((g) => used.has(g.id) || m.has(g.id))
    .map((g) => ({ account: g, used: used.has(g.id), match: m.get(g.id) || null }));
}

function setMatch(c, glAccountId, remoteId) {
  const g = db.prepare('SELECT id FROM gl_accounts WHERE id = ?').get(glAccountId);
  if (!g) throw err(400, 'Choose one of our accounts.');
  if (!remoteId) { db.prepare('DELETE FROM accounting_account_map WHERE connection_id = ? AND gl_account_id = ?').run(c.id, g.id); return; }
  const a = remoteAccounts(c).find((x) => x.id === String(remoteId) && !NOT_OFFERED.has(x.type));
  if (!a) throw err(400, 'Choose one of the QuickBooks accounts in the list.');
  db.prepare(`INSERT INTO accounting_account_map (connection_id, gl_account_id, remote_id, remote_name) VALUES (?, ?, ?, ?)
    ON CONFLICT (connection_id, gl_account_id) DO UPDATE SET remote_id = excluded.remote_id, remote_name = excluded.remote_name`).run(c.id, g.id, a.id, a.name);
}

function setStart(c, on) {
  if (!B.isDate(on)) throw err(400, 'Start date: choose a date.');
  if (db.prepare("SELECT 1 FROM accounting_sync_entries WHERE connection_id = ? AND status = 'sent' LIMIT 1").get(c.id)) throw err(400, 'Entries were already sent; the start date can no longer change.');
  return update(c.id, { start_on: on });
}

// ---------------------------------------------------------------- sync
/** Entries of these books from the start date that were not sent yet (oldest first). */
function pending(c, { limit = BATCH } = {}) {
  const s = scopeFor(c);
  return db.prepare(`SELECT DISTINCT e.* FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
    WHERE e.entry_date >= ? AND ${s.sql}
      AND NOT EXISTS (SELECT 1 FROM accounting_sync_entries x WHERE x.connection_id = ? AND x.entry_id = e.id AND x.status = 'sent')
    ORDER BY e.entry_date, e.id LIMIT ?`).all(c.start_on || '0000-01-01', ...s.params, c.id, limit);
}

function counts(c) {
  const s = scopeFor(c);
  const total = db.prepare(`SELECT COUNT(DISTINCT e.id) AS n FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id WHERE e.entry_date >= ? AND ${s.sql}`).get(c.start_on || '0000-01-01', ...s.params).n;
  const r = db.prepare("SELECT SUM(status = 'sent') AS sent, SUM(status = 'failed') AS failed FROM accounting_sync_entries WHERE connection_id = ?").get(c.id);
  return { total, sent: r.sent || 0, failed: r.failed || 0, waiting: Math.max(0, total - (r.sent || 0)) };
}

/** The QuickBooks journal entry for one of ours, or the accounts still to match. */
function journalFor(c, e, matches) {
  const lines = db.prepare('SELECT l.*, p.name AS property FROM journal_lines l LEFT JOIN properties p ON p.id = l.property_id WHERE l.entry_id = ? ORDER BY l.id').all(e.id);
  const missing = [...new Set(lines.filter((l) => !matches.has(l.account_id)).map((l) => l.account_id))];
  if (missing.length) return { missing };
  const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  return {
    body: {
      TxnDate: e.entry_date, DocNumber: `TR-${e.id}`.slice(0, 21), PrivateNote: clip(`${e.memo} (entry #${e.id})`, 4000),
      Line: lines.map((l) => ({
        DetailType: 'JournalEntryLineDetail', Amount: Number(((l.debit_cents || l.credit_cents) / 100).toFixed(2)),
        Description: clip([l.property, l.memo || e.memo].filter(Boolean).join(' · '), 4000),
        JournalEntryLineDetail: { PostingType: l.debit_cents ? 'Debit' : 'Credit', AccountRef: { value: matches.get(l.account_id).remote_id } },
      })),
    },
  };
}

/** Sends what is waiting. Returns counts; stops at the first sign-in problem. */
async function sync(c, { env = process.env, limit = BATCH } = {}) {
  if (!enabled(env)) throw err(400, 'QuickBooks sync is not set up on this server.');
  if (!c || c.status !== 'active') throw err(400, 'Connect QuickBooks first.');
  const matches = mapFor(c);
  const out = { sent: 0, failed: 0, waiting_for_accounts: 0 };
  const rec = db.prepare(`INSERT INTO accounting_sync_entries (connection_id, entry_id, status, remote_id, error) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (connection_id, entry_id) DO UPDATE SET status = excluded.status, remote_id = excluded.remote_id, error = excluded.error, attempts = attempts + 1, synced_at = datetime('now')`);
  for (const e of pending(c, { limit })) {
    const j = journalFor(c, e, matches);
    if (j.missing) { out.waiting_for_accounts++; continue; }
    try {
      const data = await api(c, 'POST', `/journalentry?minorversion=${MINOR}&requestid=${encodeURIComponent(`tr-${c.id}-${e.id}`)}`, j.body, env);
      rec.run(c.id, e.id, 'sent', String((data.JournalEntry && data.JournalEntry.Id) || ''), null);
      out.sent++;
    } catch (x) {
      if (x.status === 401) { out.stopped = x.message; break; }
      rec.run(c.id, e.id, 'failed', null, String(x.message).slice(0, 300));
      out.failed++;
    }
  }
  update(c.id, { last_sync_at: new Date(adapter.now()).toISOString().slice(0, 19).replace('T', ' '), last_error: out.stopped || (out.failed ? `${out.failed} entr${out.failed === 1 ? 'y' : 'ies'} failed; see below.` : null) });
  return out;
}

const failures = (c) => db.prepare("SELECT x.*, e.entry_date, e.memo FROM accounting_sync_entries x JOIN journal_entries e ON e.id = x.entry_id WHERE x.connection_id = ? AND x.status = 'failed' ORDER BY e.entry_date LIMIT 20").all(c.id);

async function disconnect(c, { env = process.env } = {}) {
  const s = db.prepare('SELECT refresh_enc FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
  if (s && enabled(env)) {
    try {
      await adapter.fetch(REVOKE_URL, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${env.QBO_CLIENT_ID}:${env.QBO_CLIENT_SECRET}`).toString('base64')}` }, body: JSON.stringify({ token: open(s.refresh_enc, env) }) });
    } catch { /* the token is forgotten here either way */ }
  }
  db.prepare('DELETE FROM accounting_connection_secrets WHERE connection_id = ?').run(c.id);
  return update(c.id, { status: 'disconnected', oauth_state: null });
}

/** Nightly: sync every active connection; counts only in the log. */
async function daily({ env = process.env } = {}) {
  if (!enabled(env)) return { skipped: 'not set up' };
  const out = { connections: 0, sent: 0, failed: 0 };
  for (const c of db.prepare("SELECT * FROM accounting_connections WHERE provider = 'qbo' AND status = 'active'").all()) {
    try { const r = await sync(c, { env }); out.connections++; out.sent += r.sent; out.failed += r.failed; } catch { out.failed++; }
  }
  return out;
}

module.exports = { adapter, enabled, startLink, finishLink, refreshAccounts, mapping, setMatch, setStart, pending, counts, journalFor, sync, failures, disconnect, daily, forOwner, get, remoteAccounts, NOT_OFFERED };
