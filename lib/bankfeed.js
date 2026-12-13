'use strict';
// Live bank feeds (an adapter for Plaid). Off until PLAID_CLIENT_ID and
// PLAID_SECRET are set (PLAID_ENV: sandbox by default, or production); CSV
// import keeps working either way.
//
// 1. Staff with edit access to a bank account press "Connect to the bank".
//    The bank sign-in happens on Plaid's own hosted page (no outside script on
//    our pages); Plaid sends them back to /app/bank_accounts/:id/feed/return.
// 2. We swap Plaid's one-time token for an access token (stored encrypted, in
//    its own table outside the audit trail) and pick the account whose last 4
//    digits match the bank account, or let staff choose.
// 3. New lines arrive through /transactions/sync: "Sync now" or the nightly
//    job. Only posted lines (not pending ones) from the day after the newest
//    line already on file are added, so a CSV import is not doubled. Changes
//    and removals from the bank update lines that are not matched or
//    reconciled. The usual auto-matching then runs.
// 4. If the bank needs the sign-in again, the feed shows "Reconnect" (Plaid's
//    update mode) and whoever connected it is notified.
// Logs show counts only, never tokens or transaction details.

const crypto = require('node:crypto');
const { db } = require('../db');
const accounting = require('./accounting');

const err = (status, message) => Object.assign(new Error(message), { status });
const adapter = { fetch: (...a) => fetch(...a) };

const enabled = (env = process.env) => Boolean(env.PLAID_CLIENT_ID && env.PLAID_SECRET);
const host = (env = process.env) => `https://${env.PLAID_ENV === 'production' ? 'production' : 'sandbox'}.plaid.com`;

// ---------------------------------------------------------------- secrets
function key(env = process.env) {
  if (env.BANK_FEED_KEY) {
    const k = /^[0-9a-f]{64}$/i.test(env.BANK_FEED_KEY) ? Buffer.from(env.BANK_FEED_KEY, 'hex') : Buffer.from(env.BANK_FEED_KEY, 'base64');
    if (k.length === 32) return k;
  }
  if (!env.PLAID_SECRET) throw err(500, 'Bank feeds are not set up.');
  return Buffer.from(crypto.hkdfSync('sha256', env.PLAID_SECRET, 'bank-feed', 'access-token', 32));
}
function seal(text, env) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(env), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}
function open(sealed, env) {
  const [v, iv, tag, body] = String(sealed).split('.');
  if (v !== 'v1') throw err(500, 'Unreadable bank token.');
  const d = crypto.createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}
const tokenFor = (c, env) => {
  const s = db.prepare('SELECT access_token_enc FROM bank_feed_secrets WHERE connection_id = ?').get(c.id);
  return s ? open(s.access_token_enc, env) : null;
};

// ---------------------------------------------------------------- Plaid calls
async function plaid(path, body, env = process.env) {
  const res = await adapter.fetch(`${host(env)}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }), signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(err(502, `The bank connection said: ${String(data.display_message || data.error_message || `error ${res.status}`).slice(0, 200)}`), { code: data.error_code || '' });
  return data;
}

// ---------------------------------------------------------------- records
const connectionFor = (bankAccountId) => db.prepare("SELECT * FROM bank_feed_connections WHERE bank_account_id = ? AND status != 'disconnected'").get(bankAccountId) || null;
const getConnection = (id) => db.prepare('SELECT * FROM bank_feed_connections WHERE id = ?').get(id) || null;
const update = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE bank_feed_connections SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
  return getConnection(id);
};

/** Accounts offered for choosing (deposit accounts first). */
function choices(c) {
  try { return JSON.parse(c.accounts_json || '[]'); } catch { return []; }
}

/**
 * Starts (or, for a connection that needs the bank sign-in again, renews) the
 * link. Returns the Plaid hosted page address to send the person to.
 */
async function startLink(bank, { userId, siteName = 'Terrastone Realty', returnUrl, env = process.env }) {
  if (!enabled(env)) throw err(400, 'Bank feeds are not set up on this server.');
  let c = connectionFor(bank.id);
  if (c && c.status === 'active') throw err(400, 'This account is already connected.');
  const renew = c && c.item_id && ['needs_login', 'error'].includes(c.status);
  const body = {
    client_name: String(siteName).slice(0, 30), language: 'en', country_codes: ['US'],
    user: { client_user_id: `staff-${userId}` }, hosted_link: { completion_redirect_uri: returnUrl, url_lifetime_seconds: 1800 },
  };
  if (renew) body.access_token = tokenFor(c, env);
  else Object.assign(body, { products: ['transactions'], transactions: { days_requested: 90 } });
  const out = await plaid('/link/token/create', body, env);
  if (!/^https:\/\/([a-z0-9-]+\.)*plaid\.com\//.test(String(out.hosted_link_url || ''))) throw err(502, 'The bank connection did not return a sign-in page.');
  if (c && !renew) { db.prepare('DELETE FROM bank_feed_secrets WHERE connection_id = ?').run(c.id); c = update(c.id, { link_token: out.link_token, status: 'linking' }); }
  else if (c) c = update(c.id, { link_token: out.link_token });
  else c = getConnection(Number(db.prepare('INSERT INTO bank_feed_connections (bank_account_id, link_token, created_by) VALUES (?, ?, ?)').run(bank.id, out.link_token, userId || null).lastInsertRowid));
  return { url: out.hosted_link_url, connection: c };
}

/** After the hosted page: collect the result, keep the token, pick the account. */
async function finishLink(bank, { env = process.env } = {}) {
  const c = connectionFor(bank.id);
  if (!c || !c.link_token) throw err(400, 'There is no bank connection waiting to finish. Start again.');
  const out = await plaid('/link/token/get', { link_token: c.link_token }, env);
  const sessions = Array.isArray(out.link_sessions) ? out.link_sessions : [];
  const result = sessions.flatMap((s) => (s.results && s.results.item_add_results) || []).at(-1);
  if (c.item_id && ['needs_login', 'error'].includes(c.status)) {
    // Update mode: the same item, signed in again. Its token stays the same.
    if (!sessions.some((s) => s.finished_at || s.results)) throw err(400, 'The bank sign-in was not finished.');
    update(c.id, { status: 'active', last_error: null, link_token: null });
    return { connection: getConnection(c.id), renewed: true };
  }
  if (!result || !result.public_token) throw err(400, 'The bank sign-in was not finished. Start again when you are ready.');
  const ex = await plaid('/item/public_token/exchange', { public_token: result.public_token }, env);
  const accounts = (result.accounts || []).filter((a) => !a.type || a.type === 'depository').map((a) => ({ id: String(a.id), name: String(a.name || 'Account').slice(0, 80), mask: String(a.mask || '').slice(0, 4) }));
  db.prepare('INSERT INTO bank_feed_secrets (connection_id, access_token_enc) VALUES (?, ?) ON CONFLICT (connection_id) DO UPDATE SET access_token_enc = excluded.access_token_enc').run(c.id, seal(ex.access_token, env));
  update(c.id, { item_id: String(ex.item_id || ''), institution: String(result.institution?.name || '').slice(0, 80), accounts_json: JSON.stringify(accounts), link_token: null, status: 'choose_account' });
  const pick = (bank.last4 && accounts.filter((a) => a.mask === bank.last4).length === 1) ? accounts.find((a) => a.mask === bank.last4) : (accounts.length === 1 ? accounts[0] : null);
  if (pick) return { connection: chooseAccount(bank, pick.id), chosen: true };
  if (!accounts.length) throw err(400, 'No checking or savings account was shared. Start again and choose one.');
  return { connection: getConnection(c.id), chosen: false };
}

/** Links the bank account to one account at the bank and sets the start day. */
function chooseAccount(bank, accountId) {
  const c = connectionFor(bank.id);
  if (!c || !['choose_account', 'active'].includes(c.status)) throw err(400, 'Connect to the bank first.');
  const a = choices(c).find((x) => x.id === String(accountId));
  if (!a) throw err(400, 'Choose one of the accounts the bank shared.');
  const last = db.prepare('SELECT MAX(posted_on) AS d FROM bank_transactions WHERE bank_account_id = ?').get(bank.id).d;
  const start = last ? nextDay(last) : null;
  return update(c.id, { provider_account_id: a.id, account_name: a.name, account_mask: a.mask, status: 'active', start_on: c.start_on || start, cursor: c.provider_account_id === a.id ? c.cursor : null });
}
const nextDay = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

/** Pulls new, changed and removed lines. Returns counts. */
async function sync(bank, { env = process.env } = {}) {
  const c = connectionFor(bank.id);
  if (!c || c.status !== 'active') throw err(400, 'This bank account is not connected.');
  if (!enabled(env)) throw err(400, 'Bank feeds are not set up on this server.');
  const token = tokenFor(c, env);
  let cursor = c.cursor || undefined;
  const added = [], modified = [], removed = [];
  let restarted = false;
  for (let page = 0; page < 40; page++) {
    let out;
    try {
      out = await plaid('/transactions/sync', { access_token: token, cursor, count: 500 }, env);
    } catch (e) {
      if (e.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && !restarted) { restarted = true; cursor = c.cursor || undefined; added.length = 0; modified.length = 0; removed.length = 0; continue; }
      if (e.code === 'ITEM_LOGIN_REQUIRED' || e.code === 'PENDING_EXPIRATION' || e.code === 'PENDING_DISCONNECT') {
        update(c.id, { status: 'needs_login', last_error: 'The bank needs you to sign in again.' });
        if (c.created_by) require('./notify').notify(c.created_by, { kind: 'bank_feed', title: `Reconnect the bank feed for ${bank.name}`, body: 'The bank asked for the sign-in again. New transactions arrive once it is reconnected.', link: `/app/bank_accounts/${bank.id}/reconcile`, dedupeKey: `bankfeed-login:${c.id}:${new Date().toISOString().slice(0, 10)}`, email: true });
        throw err(409, 'The bank needs you to sign in again. Press Reconnect.');
      }
      update(c.id, { last_error: e.message.slice(0, 300) });
      throw e;
    }
    added.push(...(out.added || [])); modified.push(...(out.modified || [])); removed.push(...(out.removed || []));
    cursor = out.next_cursor;
    if (!out.has_more) break;
  }
  const mine = (t) => t && t.account_id === c.provider_account_id && !t.pending && /^\d{4}-\d{2}-\d{2}$/.test(String(t.date || ''));
  const cents = (t) => -Math.round(Number(t.amount) * 100); // Plaid: positive is money out
  const fp = (t) => `plaid:${t.transaction_id}`;
  const counts = { added: 0, changed: 0, removed: 0, kept: 0, skipped: 0 };
  accounting.tx(() => {
    const ins = db.prepare(`INSERT INTO bank_transactions (bank_account_id, posted_on, description, amount_cents, reference, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (bank_account_id, fingerprint) DO NOTHING`);
    for (const t of added) {
      if (!mine(t)) continue;
      const amt = cents(t);
      if (!amt || (c.start_on && t.date < c.start_on)) { counts.skipped++; continue; }
      const desc = String(t.merchant_name || t.name || '').slice(0, 300);
      if (ins.run(bank.id, t.date, desc, amt, String(t.check_number || '').slice(0, 120), fp(t)).changes) counts.added++;
    }
    for (const t of modified) {
      if (!mine(t) || !cents(t)) continue;
      const r = db.prepare(`UPDATE bank_transactions SET posted_on = ?, description = ?, amount_cents = ? WHERE bank_account_id = ? AND fingerprint = ?
        AND status != 'matched' AND reconciliation_id IS NULL`).run(t.date, String(t.merchant_name || t.name || '').slice(0, 300), cents(t), bank.id, fp(t));
      counts.changed += r.changes;
    }
    for (const t of removed) {
      if (t.account_id && t.account_id !== c.provider_account_id) continue;
      const r = db.prepare("DELETE FROM bank_transactions WHERE bank_account_id = ? AND fingerprint = ? AND status != 'matched' AND reconciliation_id IS NULL").run(bank.id, fp(t));
      if (r.changes) counts.removed++;
      else if (db.prepare('SELECT 1 FROM bank_transactions WHERE bank_account_id = ? AND fingerprint = ?').get(bank.id, fp(t))) counts.kept++;
    }
    update(c.id, { cursor: cursor || null, last_synced_at: new Date().toISOString().replace('T', ' ').slice(0, 19), last_added: counts.added, last_error: null });
  });
  counts.matched = accounting.autoMatch(bank.id);
  return counts;
}

/** Ends the link at the bank and here. Lines already imported stay. */
async function disconnect(bank, { env = process.env } = {}) {
  const c = connectionFor(bank.id);
  if (!c) return false;
  if (enabled(env) && c.item_id) {
    try { await plaid('/item/remove', { access_token: tokenFor(c, env) }, env); } catch (e) { if (!/ITEM_NOT_FOUND|INVALID_ACCESS_TOKEN/.test(e.code || '')) console.error('[bankfeed] remove failed'); }
  }
  db.prepare('DELETE FROM bank_feed_secrets WHERE connection_id = ?').run(c.id);
  update(c.id, { status: 'disconnected', disconnected_at: new Date().toISOString().replace('T', ' ').slice(0, 19), link_token: null, cursor: null });
  return true;
}

/** Nightly: sync every connected account. */
async function daily({ env = process.env } = {}) {
  if (!enabled(env)) return 'off';
  const rows = db.prepare("SELECT c.bank_account_id FROM bank_feed_connections c WHERE c.status = 'active'").all();
  let ok = 0, failed = 0, added = 0;
  for (const r of rows) {
    const bank = db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(r.bank_account_id);
    try { added += (await sync(bank, { env })).added; ok++; } catch { failed++; }
  }
  return { accounts: rows.length, ok, failed, added };
}

const summary = () => db.prepare(`SELECT
    (SELECT COUNT(*) FROM bank_feed_connections WHERE status = 'active') AS active,
    (SELECT COUNT(*) FROM bank_feed_connections WHERE status IN ('needs_login', 'error')) AS attention`).get();

module.exports = { adapter, enabled, host, seal, open, connectionFor, choices, startLink, finishLink, chooseAccount, sync, disconnect, daily, summary };
