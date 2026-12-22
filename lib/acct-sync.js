'use strict';
// Live sync of an entity's books to an accounting program: the parts that are
// the same for QuickBooks Online (lib/qbo) and Xero (lib/xero). Each program
// is a provider with its own sign-in addresses, API calls and journal shape;
// this file keeps the connection, the encrypted tokens, the account matches
// and the record of what was sent.
//
// 1. Someone who manages the money of every property in the entity's books
//    presses "Connect". Sign-in happens on the program's own page (OAuth 2.0);
//    it sends them back to /app/accounting/sync/<program>/callback.
// 2. Tokens are stored encrypted (AES-256-GCM) in their own table, outside the
//    audit trail. The access token is renewed with the refresh token, which
//    the program replaces as it goes.
// 3. Our accounts are matched to the program's accounts by number (code), then
//    by name; staff choose the rest. Accounts a manual journal cannot use are
//    not offered.
// 4. "Sync now" and the nightly job send each journal entry of the entity's
//    books, from the start date, as one journal there (number TR-<entry>, the
//    property in each line's description). Each entry is recorded when sent
//    and carries an idempotency key, so it is never sent twice; entries that
//    use an account not matched yet wait.
// 5. If the program asks for the sign-in again, the connection shows
//    "Reconnect" and whoever connected it is notified.
// Logs show counts only, never tokens or amounts.

const crypto = require('node:crypto');
const { db } = require('../db');
const B = require('./books');

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

function make(P) {
  const adapter = { fetch: (...a) => fetch(...a), now: () => Date.now() };
  const enabled = (env = process.env) => Boolean(env[P.envId] && env[P.envSecret]);
  const basic = (env) => `Basic ${Buffer.from(`${env[P.envId]}:${env[P.envSecret]}`).toString('base64')}`;
  const offeredAcct = (a) => P.offered(a);

  // -------------------------------------------------------------- secrets
  function key(env = process.env) {
    if (env.ACCOUNTING_SYNC_KEY) {
      const k = /^[0-9a-f]{64}$/i.test(env.ACCOUNTING_SYNC_KEY) ? Buffer.from(env.ACCOUNTING_SYNC_KEY, 'hex') : Buffer.from(env.ACCOUNTING_SYNC_KEY, 'base64');
      if (k.length === 32) return k;
    }
    if (!env[P.envSecret]) throw err(500, `${P.label} sync is not set up.`);
    return Buffer.from(crypto.hkdfSync('sha256', env[P.envSecret], 'accounting-sync', `${P.id}-token`, 32));
  }
  function seal(text, env) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key(env), iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
  }
  function open(sealed, env) {
    const [v, iv, tag, body] = String(sealed).split('.');
    if (v !== 'v1') throw err(500, `Unreadable ${P.label} token.`);
    const d = crypto.createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
  }

  // -------------------------------------------------------------- records
  const get = (id) => db.prepare('SELECT * FROM accounting_connections WHERE id = ? AND provider = ?').get(id, P.id) || null;
  const forOwner = (ownerId) => db.prepare("SELECT * FROM accounting_connections WHERE provider = ? AND owner_id = ? AND status != 'disconnected'").get(P.id, ownerId) || null;
  const update = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE accounting_connections SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
    return get(id);
  };
  const remoteAccounts = (c) => { try { return JSON.parse(c.accounts_json || '[]'); } catch { return []; } };
  const offered = (c) => remoteAccounts(c).filter(offeredAcct);
  const mapFor = (c) => new Map(db.prepare('SELECT * FROM accounting_account_map WHERE connection_id = ?').all(c.id).map((m) => [m.gl_account_id, m]));
  const scopeFor = (c) => B.scope({ propertyIds: db.prepare('SELECT id FROM properties WHERE books_owner_id = ?').all(c.owner_id).map((r) => r.id) });
  const stamp = () => new Date(adapter.now()).toISOString().slice(0, 19).replace('T', ' ');

  // -------------------------------------------------------------- OAuth
  /** Starts the sign-in: returns the program's sign-in page address. */
  function startLink(ownerId, { userId, redirectUri, env = process.env }) {
    if (!enabled(env)) throw err(400, `${P.label} sync is not set up on this server.`);
    let c = forOwner(ownerId);
    if (c && c.status === 'active') throw err(400, `These books are already connected to ${P.label}.`);
    const state = crypto.randomBytes(24).toString('base64url');
    if (c) c = update(c.id, { oauth_state: state });
    else c = get(Number(db.prepare('INSERT INTO accounting_connections (provider, owner_id, oauth_state, created_by, start_on) VALUES (?, ?, ?, ?, ?)').run(P.id, ownerId, state, userId || null, `${new Date(adapter.now()).toISOString().slice(0, 4)}-01-01`).lastInsertRowid));
    const q = new URLSearchParams({ client_id: env[P.envId], response_type: 'code', scope: P.scope(env), redirect_uri: redirectUri, state });
    return { url: `${P.authUrl}?${q}`, connection: c };
  }

  async function tokenCall(form, env) {
    const res = await adapter.fetch(P.tokenUrl, {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', authorization: basic(env) },
      body: new URLSearchParams(form).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(err(res.status === 400 ? 401 : 502, `${P.label} sign-in failed (${String(data.error || res.status).slice(0, 60)}).`), { code: data.error || '' });
    return data;
  }
  function keepTokens(c, t, env) {
    const expires = adapter.now() + Math.max(60, Number(t.expires_in) || 1800) * 1000;
    db.prepare(`INSERT INTO accounting_connection_secrets (connection_id, refresh_enc, access_enc, access_expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (connection_id) DO UPDATE SET refresh_enc = excluded.refresh_enc, access_enc = excluded.access_enc, access_expires_at = excluded.access_expires_at`)
      .run(c.id, seal(t.refresh_token, env), seal(t.access_token, env), expires);
  }

  /** The return from the sign-in: checks the state, keeps the tokens, finds the company and reads its accounts. */
  async function finishLink({ state, code, query = {}, redirectUri, env = process.env }) {
    const c = state ? db.prepare("SELECT * FROM accounting_connections WHERE provider = ? AND oauth_state = ? AND status != 'disconnected'").get(P.id, String(state)) : null;
    if (!c) throw err(400, `This ${P.label} sign-in has expired or was not started here. Start again.`);
    if (!code) throw err(400, `${P.label} did not finish the sign-in. Start again when you are ready.`);
    const early = P.remoteFromQuery ? P.remoteFromQuery(query) : null;
    if (P.remoteFromQuery && !early) throw err(400, `${P.label} did not finish the sign-in. Start again when you are ready.`);
    if (early && c.remote_id && c.remote_id !== early) throw err(400, `That is a different ${P.label} company from the one these books were connected to. Disconnect first to change company.`);
    const t = await tokenCall({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri }, env);
    let remote = { id: early, name: null };
    if (!early) {
      remote = await P.remoteAfterToken({ fetch: adapter.fetch, token: t.access_token, current: c.remote_id });
      if (!remote) throw err(400, `${P.label} did not say which organisation was chosen. Start again and choose one.`);
    }
    keepTokens(c, t, env);
    update(c.id, { remote_id: String(remote.id), ...(remote.name ? { company_name: clip(remote.name, 120) } : {}), oauth_state: null, status: 'active', last_error: null });
    await refreshAccounts(get(c.id), { env });
    return get(c.id);
  }

  async function accessToken(c, env) {
    const s = db.prepare('SELECT * FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
    if (!s) throw err(401, `Connect ${P.label} again.`);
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
    update(c.id, { status: 'needs_login', last_error: `${P.label} asked for the sign-in again.` });
    if (c.created_by) {
      const o = db.prepare('SELECT name FROM owners WHERE id = ?').get(c.owner_id);
      require('./notify').notify(c.created_by, { kind: 'accounting_sync', title: `Reconnect ${P.label}`, body: `${P.label} asked for the sign-in again for ${o ? o.name : 'an entity'}'s books. Nothing is sent until it is reconnected.`, link: `/app/accounting/books/${c.owner_id}/export?target=${P.id}`, dedupeKey: `${P.id}-login:${c.id}:${new Date(adapter.now()).toISOString().slice(0, 10)}` });
    }
  }

  async function api(c, method, path, body, env, headers = {}) {
    const token = await accessToken(c, env);
    const res = await adapter.fetch(P.url(env, c, path), {
      method, signal: AbortSignal.timeout(30000),
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...P.headers(c), ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { needsLogin(c); throw err(401, `${P.label} asked for the sign-in again.`); }
    if (res.status === 429) throw Object.assign(err(429, `${P.label}'s limit on calls per minute was reached; the rest is sent at the next sync.`), { stop: true });
    const fault = P.fault(res, data);
    if (fault) throw err(res.status >= 500 ? 502 : 400, `${P.label} said: ${clip(fault, 240)}`);
    return data;
  }
  const call = (c, env) => (method, path, body, headers) => api(c, method, path, body, env, headers);

  // -------------------------------------------------------------- accounts
  /** Reads the company's accounts and matches ours by number, then by full name. */
  async function refreshAccounts(c, { env = process.env } = {}) {
    const { accounts, company } = await P.readAccounts(call(c, env), c);
    const accts = accounts.map((a) => ({ ...a, name: clip(a.name, 200) }));
    update(c.id, { accounts_json: JSON.stringify(accts), company_name: company ? clip(company, 120) : c.company_name });
    const offer = accts.filter(offeredAcct);
    const have = mapFor(c);
    const ins = db.prepare('INSERT OR IGNORE INTO accounting_account_map (connection_id, gl_account_id, remote_id, remote_name) VALUES (?, ?, ?, ?)');
    let matched = 0;
    for (const g of db.prepare('SELECT * FROM gl_accounts').all()) {
      if (have.has(g.id)) continue;
      const hit = offer.find((a) => a.number && a.number === String(g.code)) || offer.find((a) => a.name.toLowerCase() === String(g.name).toLowerCase());
      if (hit) { ins.run(c.id, g.id, hit.id, hit.name); matched++; }
    }
    return { accounts: accts.length, matched };
  }

  /** Our accounts used by these books (or matched), each with its match. */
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
    const a = offered(c).find((x) => x.id === String(remoteId));
    if (!a) throw err(400, `Choose one of the ${P.label} accounts in the list.`);
    db.prepare(`INSERT INTO accounting_account_map (connection_id, gl_account_id, remote_id, remote_name) VALUES (?, ?, ?, ?)
      ON CONFLICT (connection_id, gl_account_id) DO UPDATE SET remote_id = excluded.remote_id, remote_name = excluded.remote_name`).run(c.id, g.id, a.id, a.name);
  }

  function setStart(c, on) {
    if (!B.isDate(on)) throw err(400, 'Start date: choose a date.');
    if (db.prepare("SELECT 1 FROM accounting_sync_entries WHERE connection_id = ? AND status = 'sent' LIMIT 1").get(c.id)) throw err(400, 'Entries were already sent; the start date can no longer change.');
    return update(c.id, { start_on: on });
  }

  // -------------------------------------------------------------- sync
  /** Entries of these books from the start date that were not sent yet (oldest first). */
  function pending(c, { limit = P.batch } = {}) {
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

  /** The program's journal for one of ours, or the accounts still to match. */
  function journalFor(c, e, matches) {
    const lines = db.prepare('SELECT l.*, p.name AS property FROM journal_lines l LEFT JOIN properties p ON p.id = l.property_id WHERE l.entry_id = ? ORDER BY l.id').all(e.id);
    const missing = [...new Set(lines.filter((l) => !matches.has(l.account_id)).map((l) => l.account_id))];
    if (missing.length) return { missing };
    const byId = new Map(remoteAccounts(c).map((a) => [a.id, a]));
    return { body: P.journal(e, lines.map((l) => ({ ...l, remote: byId.get(matches.get(l.account_id).remote_id) || { id: matches.get(l.account_id).remote_id }, text: clip([l.property, l.memo || e.memo].filter(Boolean).join(' · '), 4000) }))) };
  }

  /** Sends what is waiting. Returns counts; stops at the first sign-in or rate-limit problem. */
  async function sync(c, { env = process.env, limit = P.batch } = {}) {
    if (!enabled(env)) throw err(400, `${P.label} sync is not set up on this server.`);
    if (!c || c.status !== 'active') throw err(400, `Connect ${P.label} first.`);
    const matches = mapFor(c);
    const out = { sent: 0, failed: 0, waiting_for_accounts: 0 };
    const rec = db.prepare(`INSERT INTO accounting_sync_entries (connection_id, entry_id, status, remote_id, error) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (connection_id, entry_id) DO UPDATE SET status = excluded.status, remote_id = excluded.remote_id, error = excluded.error, attempts = attempts + 1, synced_at = datetime('now')`);
    const send = call(c, env);
    for (const e of pending(c, { limit })) {
      const j = journalFor(c, e, matches);
      if (j.missing) { out.waiting_for_accounts++; continue; }
      try {
        const remoteId = await P.post(send, j.body, `tr-${c.id}-${e.id}`);
        rec.run(c.id, e.id, 'sent', String(remoteId || ''), null);
        out.sent++;
      } catch (x) {
        if (x.status === 401 || x.stop) { out.stopped = x.message; break; }
        rec.run(c.id, e.id, 'failed', null, String(x.message).slice(0, 300));
        out.failed++;
      }
    }
    update(c.id, { last_sync_at: stamp(), last_error: out.stopped || (out.failed ? `${out.failed} entr${out.failed === 1 ? 'y' : 'ies'} failed; see below.` : null) });
    return out;
  }

  const failures = (c) => db.prepare("SELECT x.*, e.entry_date, e.memo FROM accounting_sync_entries x JOIN journal_entries e ON e.id = x.entry_id WHERE x.connection_id = ? AND x.status = 'failed' ORDER BY e.entry_date LIMIT 20").all(c.id);

  async function disconnect(c, { env = process.env } = {}) {
    const s = db.prepare('SELECT refresh_enc FROM accounting_connection_secrets WHERE connection_id = ?').get(c.id);
    if (s && enabled(env)) {
      try { await P.revoke({ fetch: adapter.fetch, basic: basic(env), token: open(s.refresh_enc, env) }); } catch { /* the token is forgotten here either way */ }
    }
    db.prepare('DELETE FROM accounting_connection_secrets WHERE connection_id = ?').run(c.id);
    return update(c.id, { status: 'disconnected', oauth_state: null });
  }

  /** Nightly: sync every active connection; counts only in the log. */
  async function daily({ env = process.env } = {}) {
    if (!enabled(env)) return { skipped: 'not set up' };
    const out = { connections: 0, sent: 0, failed: 0 };
    for (const c of db.prepare("SELECT * FROM accounting_connections WHERE provider = ? AND status = 'active'").all(P.id)) {
      try { const r = await sync(c, { env }); out.connections++; out.sent += r.sent; out.failed += r.failed; } catch { out.failed++; }
    }
    return out;
  }

  return { provider: P, adapter, enabled, startLink, finishLink, refreshAccounts, mapping, setMatch, setStart, pending, counts, journalFor, sync, failures, disconnect, daily, forOwner, get, remoteAccounts, offered };
}

module.exports = { make };
