'use strict';
// Integrations: personal API tokens (Bearer) for /api/v1 and /mcp, the MCP
// server's tools, online rent payments (Stripe Checkout; off until keys are
// set) and app settings.

const crypto = require('node:crypto');
const { db } = require('../db');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---------------------------------------------------------------------------
// API tokens
// ---------------------------------------------------------------------------
function createToken(userId, { name, scope = 'read', days = 90 }) {
  if (!['read', 'write'].includes(scope)) throw Object.assign(new Error('scope must be read or write'), { status: 400 });
  const d = Math.min(Math.max(Number(days) || 90, 1), 365);
  const token = `rt_${crypto.randomBytes(30).toString('base64url')}`;
  db.prepare("INSERT INTO api_tokens (user_id, name, token_hash, prefix, scope, expires_at) VALUES (?, ?, ?, ?, ?, datetime('now', ?))")
    .run(userId, String(name || 'API token').slice(0, 80), sha256(token), token.slice(0, 9), scope, `+${d} days`);
  return token;
}
const tokensFor = (userId) => db.prepare('SELECT id, name, prefix, scope, created_at, last_used_at, expires_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC').all(userId);
const revokeToken = (userId, id) => db.prepare("UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(id, userId).changes;

function userForToken(token) {
  if (!/^rt_[A-Za-z0-9_-]{20,}$/.test(String(token || ''))) return null;
  const t = db.prepare("SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))").get(sha256(token));
  if (!t) return null;
  db.prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-1 minute'))").run(t.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(t.user_id);
  return user ? { user, scope: t.scope } : null;
}

/** Express middleware: "Authorization: Bearer rt_…" signs the request in as the token's user. */
function bearerAuth(req, res, next) {
  const h = req.get('authorization') || '';
  if (!/^Bearer\s+/i.test(h)) return next();
  const found = userForToken(h.replace(/^Bearer\s+/i, '').trim());
  if (!found) return res.status(401).json({ error: 'Invalid or expired API token.' });
  if (found.scope === 'read' && !['GET', 'HEAD'].includes(req.method) && !req.path.startsWith('/mcp')) return res.status(403).json({ error: 'This token is read-only.' });
  req.user = found.user;
  req.tokenScope = found.scope;
  res.locals.user = found.user;
  next();
}

// ---------------------------------------------------------------------------
// Webhook subscriptions
// ---------------------------------------------------------------------------
function addWebhook(userId, { url, events = '*' }) {
  let u;
  try { u = new URL(String(url)); } catch { throw Object.assign(new Error('Enter a valid URL.'), { status: 400 }); }
  if (u.protocol !== 'https:') throw Object.assign(new Error('Webhook URLs must use https://.'), { status: 400 });
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|0\.)/.test(u.hostname)) throw Object.assign(new Error('Webhook URLs must be public addresses.'), { status: 400 });
  const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
  const ev = String(events || '*').split(',').map((s) => s.trim()).filter((s) => s === '*' || /^[a-z_]+\.[a-z_]+$/.test(s)).join(',') || '*';
  db.prepare('INSERT INTO webhook_subscriptions (url, events, secret, created_by) VALUES (?, ?, ?, ?)').run(u.toString(), ev, secret, userId);
  return secret;
}
const webhooks = () => db.prepare(`SELECT id, url, events, active, failures, last_status, created_at,
  (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.subscription_id = s.id AND d.status = 'pending') AS pending FROM webhook_subscriptions s ORDER BY id DESC`).all();

// ---------------------------------------------------------------------------
// MCP (Model Context Protocol) server over HTTP: JSON-RPC 2.0, stateless.
// ---------------------------------------------------------------------------
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function mcpTools(scope) {
  const tools = [
    { name: 'list_resource_types', description: 'List the record types (properties, units, leases, work_orders, charges, bills, prospects, …) with their fields.', inputSchema: { type: 'object', properties: {} } },
    { name: 'list_records', description: 'List records of one type that the signed-in user may see. Filters are field=value pairs on reference, enum, integer or boolean fields; q searches text.', inputSchema: { type: 'object', required: ['resource'], properties: { resource: { type: 'string' }, filters: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } }, q: { type: 'string' }, page: { type: 'integer', minimum: 1 } } } },
    { name: 'get_record', description: 'Get one record by type and id.', inputSchema: { type: 'object', required: ['resource', 'id'], properties: { resource: { type: 'string' }, id: { type: 'integer' } } } },
    { name: 'kpis', description: 'Portfolio KPIs: occupancy, collections, delinquency, work orders, leads, payables, 12-month income and expenses.', inputSchema: { type: 'object', properties: {} } },
    { name: 'ask_report', description: 'Answer a reporting question in plain English (e.g. "unpaid charges by property"). Returns the report definition used and the rows.', inputSchema: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } } },
    { name: 'lease_ledger', description: 'Charges, payments and running balance for one lease.', inputSchema: { type: 'object', required: ['lease_id'], properties: { lease_id: { type: 'integer' } } } },
  ];
  if (scope === 'write') {
    tools.push({ name: 'create_work_order', description: 'Create a maintenance work order at a property the user manages (or, for residents, their own unit).', inputSchema: { type: 'object', required: ['property_id', 'title'], properties: { property_id: { type: 'integer' }, unit_id: { type: 'integer' }, title: { type: 'string' }, description: { type: 'string' }, priority: { type: 'string', enum: ['low', 'normal', 'high', 'emergency'] } } } });
  }
  return tools;
}

async function mcpCall(name, args, { ax, scope }) {
  const R = require('./resources');
  const reports = require('./reports');
  const accounting = require('./accounting');
  const result = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], structuredContent: Array.isArray(data) ? { items: data } : data });
  const fail = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });
  switch (name) {
    case 'list_resource_types': return result(R.schema().map((s) => ({ resource: s.resource, fields: s.fields.map((f) => `${f.name}:${f.type}`), filters: s.filters })));
    case 'list_records': {
      if (!R.getDef(args.resource)) return fail(`Unknown resource: ${args.resource}`);
      const out = R.list(ax, args.resource, { ...(args.filters || {}), q: args.q, page: args.page, per_page: 50 });
      return result({ ...out, data: out.data.map((r) => R.present(ax, args.resource, r)) });
    }
    case 'get_record': {
      if (!R.getDef(args.resource)) return fail(`Unknown resource: ${args.resource}`);
      const row = R.get(ax, args.resource, Number(args.id));
      return row ? result(R.present(ax, args.resource, row)) : fail('Not found.');
    }
    case 'kpis': return reports.canReport(ax) ? result(reports.kpis(ax)) : fail('KPIs are for staff and owners.');
    case 'ask_report': {
      const q = await reports.fromQuestion(args.question, ax);
      const r = reports.run(q.definition, ax);
      return result({ explanation: q.explanation, definition: q.definition, columns: r.columns.map((c) => ({ key: c.key, label: c.label, type: c.type })), rows: r.rows.slice(0, 200), money: 'integer cents' });
    }
    case 'lease_ledger': {
      if (!R.get(ax, 'leases', Number(args.lease_id))) return fail('Not found.');
      return result({ balance_cents: accounting.leaseBalance(Number(args.lease_id)), entries: accounting.leaseLedger(Number(args.lease_id)) });
    }
    case 'create_work_order': {
      if (scope !== 'write') return fail('This token is read-only.');
      const { property_id, unit_id, title, description, priority } = args;
      try { return result(R.create(ax, 'work_orders', { property_id, unit_id, title, description, priority })); } catch (e) { return fail(e.message); }
    }
    default: return null;
  }
}

/** Handles one JSON-RPC message; returns the response object (or null for notifications). */
async function mcpHandle(msg, ctx, { siteName = 'Property platform' } = {}) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(-32600, 'Invalid request');
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      const v = MCP_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : MCP_VERSIONS[1];
      return reply({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: `${siteName} MCP`, version: '1.0.0' },
        instructions: 'Tools read and change property-management data as the API token\'s user, within that user\'s access. Money is integer cents.' });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: mcpTools(ctx.scope) });
    case 'tools/call': {
      try {
        const out = await mcpCall(msg.params?.name, msg.params?.arguments || {}, ctx);
        return out ? reply(out) : error(-32602, `Unknown tool: ${msg.params?.name}`);
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e.status && e.status < 500 ? e.message : 'The tool failed.' }], isError: true });
      }
    }
    default:
      if (isNotification || msg.method.startsWith('notifications/')) return null;
      return error(-32601, `Method not found: ${msg.method}`);
  }
}

// ---------------------------------------------------------------------------
// Online rent payments: Stripe Checkout (card / US bank account)
// ---------------------------------------------------------------------------
const stripeEnabled = (env = process.env) => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);

async function startCheckout({ leaseId, userId, amountCents, publicBaseUrl, env = process.env, fetchImpl = fetch }) {
  if (!stripeEnabled(env)) throw Object.assign(new Error('Online payments are not set up yet.'), { status: 503 });
  if (!Number.isSafeInteger(amountCents) || amountCents < 100) throw Object.assign(new Error('Enter at least $1.00.'), { status: 400 });
  const { id } = db.prepare("INSERT INTO payment_intents (lease_id, user_id, amount_cents, provider) VALUES (?, ?, ?, 'stripe') RETURNING id").get(leaseId, userId, amountCents);
  const body = new URLSearchParams({
    mode: 'payment', 'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(amountCents), 'line_items[0][price_data][product_data][name]': `Rent payment, lease #${leaseId}`,
    'payment_method_types[0]': 'card', 'payment_method_types[1]': 'us_bank_account',
    client_reference_id: String(id), 'metadata[intent_id]': String(id), 'metadata[lease_id]': String(leaseId),
    success_url: `${publicBaseUrl}/app/portal?paid=1`, cancel_url: `${publicBaseUrl}/app/portal?cancelled=1`,
  });
  const res = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST', body, signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': `intent-${id}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) {
    db.prepare("UPDATE payment_intents SET status = 'failed', updated_at = datetime('now') WHERE id = ?").run(id);
    console.error(`[payments] checkout failed: HTTP ${res.status}`);
    throw Object.assign(new Error('The payment page could not be opened. Try again later.'), { status: 502 });
  }
  db.prepare("UPDATE payment_intents SET provider_session_id = ?, updated_at = datetime('now') WHERE id = ?").run(data.id, id);
  return data.url;
}

/** Verifies Stripe's signature header (t=…,v1=…) over the raw body. */
function verifyStripe(rawBody, header, secret, { toleranceSec = 300, now = Date.now() } = {}) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), v]));
  const sigs = String(header || '').split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!parts.t || !sigs.length) return false;
  if (Math.abs(now / 1000 - Number(parts.t)) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/** checkout.session.completed → a succeeded payment, posted and applied to charges. */
function stripeEvent(event) {
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') {
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      db.prepare("UPDATE payment_intents SET status = ?, updated_at = datetime('now') WHERE provider_session_id = ? AND status = 'created'")
        .run(event.type.endsWith('expired') ? 'expired' : 'failed', event.data?.object?.id);
    }
    return { ignored: true };
  }
  const s = event.data.object;
  if (s.payment_status !== 'paid') return { pending: true };
  const intent = db.prepare('SELECT * FROM payment_intents WHERE provider_session_id = ?').get(s.id);
  if (!intent || intent.status === 'completed') return { duplicate: Boolean(intent) };
  if (s.amount_total !== intent.amount_cents) return { mismatch: true };
  const accounting = require('./accounting');
  // Bank (ACH) payments settle days later and arrive as async_payment_succeeded; cards are paid at once.
  const method = event.type === 'checkout.session.async_payment_succeeded' ? 'ach' : 'card';
  return accounting.tx(() => {
    const { id } = db.prepare(`INSERT INTO payments (lease_id, amount_cents, method, status, received_on, reference, memo, provider, provider_payment_id, created_by)
      VALUES (?, ?, ?, 'succeeded', date('now'), ?, 'Online payment', 'stripe', ?, ?) RETURNING id`).get(intent.lease_id, intent.amount_cents, method, String(s.payment_intent || s.id).slice(0, 120), s.id, intent.user_id);
    db.prepare("UPDATE payment_intents SET status = 'completed', payment_id = ?, updated_at = datetime('now') WHERE id = ?").run(id, intent.id);
    accounting.syncPayment(id, intent.user_id);
    return { payment_id: id };
  });
}

// ---------------------------------------------------------------------------
// Settings stored in the database (non-secret)
// ---------------------------------------------------------------------------
const getSetting = (key, fallback = null) => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? fallback;
const setSetting = (key, value) => db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").run(key, String(value));

module.exports = {
  createToken, tokensFor, revokeToken, userForToken, bearerAuth, addWebhook, webhooks,
  mcpTools, mcpHandle, MCP_VERSIONS, stripeEnabled, startCheckout, verifyStripe, stripeEvent, getSetting, setSetting,
};
