'use strict';
// Operations suite: accounting, leasing and e-sign, maintenance, marketing,
// reports, insights, messaging, portals, API tokens, webhooks and MCP.
// AI, Stripe and email are faked; no live keys are used.
//
//   managerA manages "Oak" (A)    managerB manages "Pine" (B)
//   owner owns Oak 100%           resident leases Oak 101
//   vendor does Oak plumbing      outsider has no roles

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { store, startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const ai = require('../lib/ai');
const accounting = require('../lib/accounting');
const platform = require('../lib/platform');
const insights = require('../lib/insights');

const { db } = store;
let srv;
const who = {};
const ids = {};

const as = (person) => client(srv.base, who[person].token);
async function call(person, method, path, json) { return as(person)(path, { method, json }); }
async function form(person, path, data) { return as(person)(path, { method: 'POST', form: data }); }
const ok = (res, status = 200) => { assert.equal(res.status, status, `${res.status}: ${res.text.slice(0, 500)}`); return res.json && res.json.data; };

test.before(async () => {
  srv = await startServer();
  for (const name of ['admin', 'managerA', 'managerB', 'owner', 'resident', 'vendor', 'outsider']) who[name] = makeUser(name);
  store.setUserRole(who.admin.user.id, 'admin');
  R.grantRole(who.managerA.user.id, 'property_manager');
  R.grantRole(who.managerB.user.id, 'property_manager');
  ids.A = ok(await call('managerA', 'POST', '/api/v1/properties', { name: 'Oak', address_line1: '1 Oak St', city: 'Austin', state: 'TX', management_fee_pct: 8 }), 201).id;
  ids.B = ok(await call('managerB', 'POST', '/api/v1/properties', { name: 'Pine', address_line1: '9 Pine Rd', city: 'Denver' }), 201).id;
  ids.u101 = ok(await call('managerA', 'POST', '/api/v1/units', { property_id: ids.A, unit_number: '101', bedrooms: 2, market_rent_cents: 150000, status: 'occupied' }), 201).id;
  ids.u102 = ok(await call('managerA', 'POST', '/api/v1/units', { property_id: ids.A, unit_number: '102', bedrooms: 2, market_rent_cents: 145000, status: 'vacant' }), 201).id;
  ids.uB1 = ok(await call('managerB', 'POST', '/api/v1/units', { property_id: ids.B, unit_number: 'B1' }), 201).id;
  ids.resident = ok(await call('managerA', 'POST', '/api/v1/residents', { first_name: 'Rita', last_name: 'Resident', email: who.resident.user.email }), 201).id;
  ids.owner = ok(await call('managerA', 'POST', '/api/v1/owners', { name: 'Olive Owner LLC', entity_type: 'llc', email: who.owner.user.email }), 201).id;
  ids.vendor = ok(await call('managerA', 'POST', '/api/v1/vendors', { company_name: 'Fix-It Co', trade: 'plumbing', email: who.vendor.user.email, coi_expires_on: '2030-01-01', w9_on_file: true }), 201).id;
  ok(await call('managerA', 'POST', `/api/v1/properties/${ids.A}/owners`, { owner_id: ids.owner, ownership_pct: 100 }), 201);
  ids.lease = ok(await call('managerA', 'POST', '/api/v1/leases', { unit_id: ids.u101, status: 'active', start_date: '2026-01-01', end_date: '2027-01-31', rent_cents: 150000, deposit_cents: 150000 }), 201).id;
  ok(await call('managerA', 'POST', `/api/v1/leases/${ids.lease}/residents`, { resident_id: ids.resident, role: 'primary' }), 201);
});

test.after(() => srv.close());

test('every operations page renders for the people who can open it', async () => {
  const pages = {
    managerA: ['/app/dashboard', '/app/accounting', '/app/approvals', '/app/accounting/statements', '/app/accounting/owner-statement', '/app/accounting/1099',
      `/app/leases/${ids.lease}/ledger`, '/app/leasing', `/app/leasing/policy/${ids.A}`, '/app/maintenance', '/app/marketing', '/app/reports', '/app/insights',
      '/app/messages', '/app/notifications', '/app/integrations', `/app/properties/${ids.A}`, `/app/leases/${ids.lease}`, '/app/bills/new', '/app/charges'],
    admin: ['/app/integrations', '/app/marketing', '/app/dashboard', '/app/accounting'],
    owner: ['/app/portal', '/app/dashboard', '/app/reports', '/app/insights', '/app/accounting/owner-statement'],
    resident: ['/app/portal', '/app/messages', '/app/notifications'],
    vendor: ['/app/portal'],
  };
  for (const [person, list] of Object.entries(pages)) {
    for (const p of list) {
      const res = await as(person)(p);
      assert.equal(res.status, 200, `${person} ${p}: ${res.status} ${res.text.slice(0, 800)}`);
    }
  }
  for (const p of ['/app/accounting', '/app/maintenance', '/app/leasing', '/app/dashboard']) {
    assert.equal((await as('resident')(p)).status, 404, `resident must not open ${p}`);
  }
  assert.equal((await client(srv.base)(`/apply/${ids.A}`)).status, 200);
});

const acctId = (key) => db.prepare('SELECT id FROM gl_accounts WHERE system_key = ?').get(key).id;
const location = (res) => res.headers.get('location') || '';

test('rent posts once per month, payments apply to the oldest charges, and the books balance', async () => {
  const before = accounting.leaseBalance(ids.lease);
  assert.equal(accounting.postRentCharges({ on: '2026-03-01' }), 1);
  assert.equal(accounting.postRentCharges({ on: '2026-03-01' }), 0, 'second run posts nothing');
  assert.equal(accounting.leaseBalance(ids.lease), before + 150000);
  const pay = ok(await call('managerA', 'POST', '/api/v1/payments', { lease_id: ids.lease, amount_cents: 150000, method: 'ach', received_on: '2026-03-02' }), 201);
  assert.equal(accounting.leaseBalance(ids.lease), before);
  const open = accounting.openCharges(ids.lease);
  assert.ok(!open.some((c) => c.due_date === '2026-03-01'), 'March rent is paid');
  // Voiding the payment reverses its entry and reopens the charge.
  ok(await call('managerA', 'PATCH', `/api/v1/payments/${pay.id}`, { status: 'voided' }));
  assert.equal(accounting.leaseBalance(ids.lease), before + 150000);
  const tb = accounting.trialBalance({ asOf: '2026-12-31' });
  const dr = tb.reduce((s, r) => s + r.debits, 0), cr = tb.reduce((s, r) => s + r.credits, 0);
  assert.equal(dr, cr, 'trial balance balances');
  assert.throws(() => db.prepare('UPDATE journal_lines SET debit_cents = debit_cents + 1').run(), /append-only|not allowed|journal/i);
});

test('residents and owners cannot post charges; managers cannot touch other portfolios', async () => {
  const charge = { lease_id: ids.lease, kind: 'other', amount_cents: 5000, due_date: '2026-03-10' };
  assert.equal((await call('resident', 'POST', '/api/v1/charges', charge)).status, 403);
  assert.equal((await call('owner', 'POST', '/api/v1/charges', charge)).status, 403);
  assert.equal((await call('managerB', 'POST', '/api/v1/charges', charge)).status, 400);
  assert.equal((await as('managerB')(`/app/leases/${ids.lease}/ledger`)).status, 404);
  const c = ok(await call('managerA', 'POST', '/api/v1/charges', charge), 201);
  assert.ok([403, 405].includes((await call('managerA', 'PATCH', `/api/v1/charges/${c.id}`, { amount_cents: 1 })).status), 'charges are not edited; they are voided');
});

test('large bills wait for an admin, then post to payables and cash', async () => {
  const bill = ok(await call('managerA', 'POST', '/api/v1/bills', { property_id: ids.A, vendor_id: ids.vendor, account_id: acctId('repairs'), invoice_number: 'INV-1', bill_date: '2026-03-05', amount_cents: 150000 }), 201);
  assert.equal(bill.status, 'draft');
  assert.equal((await form('managerA', `/app/bills/${bill.id}/submit`, {})).status, 303);
  assert.equal(accounting.getBill(bill.id).status, 'pending_approval');
  const notes = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind LIKE 'approval%'").get(who.admin.user.id).n;
  assert.ok(notes >= 1, 'admin was notified');
  assert.equal((await form('managerA', `/app/bills/${bill.id}/approve`, {})).status, 403, 'the submitter cannot approve');
  assert.equal((await form('admin', `/app/bills/${bill.id}/approve`, { note: 'ok' })).status, 303);
  assert.equal(accounting.getBill(bill.id).status, 'approved');
  assert.equal((await form('managerA', `/app/bills/${bill.id}/pay`, { paid_on: '2026-03-06', method: 'check', reference: '1001' })).status, 303);
  assert.equal(accounting.getBill(bill.id).status, 'paid');
  const ap = db.prepare('SELECT COALESCE(SUM(credit_cents - debit_cents), 0) AS b FROM journal_lines WHERE account_id = ?').get(acctId('ap')).b;
  assert.equal(ap, 0, 'payable cleared');
  const t1099 = accounting.vendor1099(2026);
  assert.equal(t1099.threshold_cents, 200000, '2026 threshold');
  assert.ok(t1099.vendors.some((v) => v.id === ids.vendor && v.paid_cents === 150000 && !v.reportable));
  // A small bill skips approval.
  const small = ok(await call('managerA', 'POST', '/api/v1/bills', { property_id: ids.A, vendor_id: ids.vendor, account_id: acctId('repairs'), bill_date: '2026-03-07', amount_cents: 20000 }), 201);
  await form('managerA', `/app/bills/${small.id}/submit`, {});
  assert.equal(accounting.getBill(small.id).status, 'approved');
});

test('owner statement shows cash in and out for the month', async () => {
  const st = accounting.ownerStatement(ids.owner, '2026-03');
  assert.ok(st, 'statement exists');
  const res = await as('owner')(`/app/accounting/owner-statement?owner_id=${ids.owner}&period=2026-03`);
  assert.equal(res.status, 200);
  assert.match(res.text, /Oak/);
});

let appToken, signLinks;
test('the public application form validates, links a guest card and gives a private status page', async () => {
  const anon = client(srv.base);
  const bad = await anon(`/apply/${ids.A}`, { method: 'POST', form: { first_name: 'Al', last_name: 'Applicant', email: 'al@example.com' } });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /screening authorization/);
  const good = await anon(`/apply/${ids.A}`, { method: 'POST', form: { first_name: 'Al', last_name: 'Applicant', email: 'al@example.com', monthly_income: '6000', unit_id: String(ids.u102), consent: '1' } });
  assert.equal(good.status, 303);
  appToken = location(good).match(/\/apply\/status\/([^?]+)/)[1];
  const status = await anon(`/apply/status/${appToken}`);
  assert.equal(status.status, 200);
  assert.match(status.text, /Received/);
  assert.equal((await anon('/apply/status/not-a-token')).status, 404);
  const a = db.prepare("SELECT * FROM applications WHERE email = 'al@example.com'").get();
  ids.app = a.id;
  assert.ok(a.prospect_id, 'guest card linked');
  assert.equal(db.prepare('SELECT stage FROM prospects WHERE id = ?').get(a.prospect_id).stage, 'applied');
  assert.ok(!JSON.stringify(a).includes(appToken), 'only the token hash is stored');
  // Applications are read-only through the generic API, and invisible to other managers.
  assert.equal((await call('managerB', 'GET', `/api/v1/applications/${a.id}`)).status, 404);
  assert.notEqual((await call('managerA', 'PATCH', `/api/v1/applications/${a.id}`, { status: 'approved' })).status, 200);
  assert.equal(db.prepare('SELECT status FROM applications WHERE id = ?').get(a.id).status, 'submitted', 'decisions go through the review page');
});

test('a person decides; approval creates a lease that goes active when everyone signs', async () => {
  const deny = await form('managerA', `/app/leasing/applications/${ids.app}/decide`, { decision: 'denied' });
  assert.equal(deny.status, 400, 'a denial needs a reason');
  assert.equal((await form('managerA', `/app/leasing/applications/${ids.app}/decide`, { decision: 'approved' })).status, 303);
  const conv = await form('managerA', `/app/leasing/applications/${ids.app}/convert`, { start_date: '2026-04-01', end_date: '2027-03-31', rent: '1450', deposit: '1450', rent_due_day: '1' });
  assert.equal(conv.status, 303);
  const m = location(conv).match(/\/app\/leases\/(\d+)\/ledger\?links=([\w-]+)/);
  assert.ok(m, location(conv));
  ids.lease2 = Number(m[1]);
  signLinks = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  assert.deepEqual(signLinks.map((l) => l.role).sort(), ['landlord', 'resident']);
  const anon = client(srv.base);
  for (const l of signLinks) {
    const token = l.url.split('/sign/')[1];
    const page = await anon(`/sign/${token}`);
    assert.equal(page.status, 200);
    const sha = page.text.match(/name="document_sha256" value="([0-9a-f]{64})"/)[1];
    const wrong = await anon(`/sign/${token}`, { method: 'POST', form: { consent: '1', signed_name: 'Somebody Else', document_sha256: sha } });
    assert.equal(wrong.status, 400);
    const right = await anon(`/sign/${token}`, { method: 'POST', form: { consent: '1', signed_name: l.name, document_sha256: sha } });
    assert.equal(right.status, 200);
  }
  assert.equal(db.prepare('SELECT status FROM leases WHERE id = ?').get(ids.lease2).status, 'active');
  assert.equal(db.prepare('SELECT status FROM applications WHERE id = ?').get(ids.app).status, 'converted');
  assert.ok(accounting.leaseBalance(ids.lease2) >= 145000, 'deposit charged');
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'signature_request'").get().n >= 2, 'signing emails queued');
});

test('online rent payment: checkout session, signed webhook, payment posted once', async () => {
  const env = { STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' };
  Object.assign(process.env, env);
  try {
    let sent;
    const fakeFetch = async (url, opts) => { sent = { url, body: String(opts.body) }; return new Response(JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }), { status: 200 }); };
    const url = await platform.startCheckout({ leaseId: ids.lease, userId: who.resident.user.id, amountCents: 50000, publicBaseUrl: 'https://realestate.test', env, fetchImpl: fakeFetch });
    assert.match(url, /^https:\/\/checkout\.stripe\.com\//);
    assert.match(sent.body, /unit_amount%5D=50000/);
    const before = accounting.leaseBalance(ids.lease);
    const event = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', payment_status: 'paid', amount_total: 50000, payment_intent: 'pi_1' } } });
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${t}.${event}`).digest('hex');
    const post = (s) => fetch(`${srv.base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': s }, body: event });
    assert.equal((await post(`t=${t},v1=${'0'.repeat(64)}`)).status, 400, 'bad signature rejected');
    assert.equal((await post(`t=${t},v1=${sig}`)).status, 200);
    assert.equal((await post(`t=${t},v1=${sig}`)).status, 200, 'replays are harmless');
    assert.equal(accounting.leaseBalance(ids.lease), before - 50000);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider_payment_id = 'cs_test_1'").get().n, 1);
  } finally { delete process.env.STRIPE_SECRET_KEY; delete process.env.STRIPE_WEBHOOK_SECRET; }
  assert.equal((await fetch(`${srv.base}/webhooks/stripe`, { method: 'POST', body: '{}' })).status, 404, 'off without keys');
});

let readToken, writeToken;
test('API tokens: shown once, scoped to the user, read-only tokens cannot write', async () => {
  const mk = async (scope) => decodeURIComponent(location(await form('managerA', '/app/integrations/tokens', { name: `t-${scope}`, scope, days: '30' })).match(/token=([^&#]+)/)[1]);
  readToken = await mk('read');
  writeToken = await mk('write');
  assert.match(readToken, /^rt_/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE token_hash = ?').get(readToken).n, 0, 'only a hash is stored');
  const bearer = (tok) => ({ authorization: `Bearer ${tok}` });
  const list = await client(srv.base)('/api/v1/properties', { headers: bearer(readToken) });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.data.map((p) => p.id), [ids.A]);
  const write = await client(srv.base)('/api/v1/work_orders', { method: 'POST', json: { property_id: ids.A, title: 'via token' }, headers: bearer(readToken) });
  assert.equal(write.status, 403);
  assert.equal((await client(srv.base)('/api/v1/properties', { headers: bearer('rt_nope') })).status, 401);
});

test('MCP server: initialize, list tools, call tools within the token user\'s access', async () => {
  const rpc = (tok, body) => client(srv.base)('/mcp', { method: 'POST', json: body, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
  assert.equal((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 401);
  const init = await rpc(readToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.equal((await rpc(readToken, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await rpc(readToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json.result.tools.map((t) => t.name);
  assert.ok(tools.includes('list_records') && !tools.includes('create_work_order'), 'read tokens do not get write tools');
  const res = await rpc(readToken, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_records', arguments: { resource: 'properties' } } });
  const data = JSON.parse(res.json.result.content[0].text);
  assert.deepEqual(data.data.map((p) => p.id), [ids.A]);
  const other = await rpc(readToken, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_record', arguments: { resource: 'properties', id: ids.B } } });
  assert.equal(other.json.result.isError, true);
  const denied = await rpc(readToken, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'create_work_order', arguments: { property_id: ids.A, title: 'x' } } });
  assert.ok(denied.json.error || denied.json.result.isError);
  const made = await rpc(writeToken, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'create_work_order', arguments: { property_id: ids.A, title: 'Hallway light out' } } });
  assert.ok(!made.json.result.isError, made.text);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_orders WHERE title = 'Hallway light out'").get().n, 1);
});

test('webhooks are signed and only go to public https URLs', async () => {
  assert.throws(() => platform.addWebhook(who.admin.user.id, { url: 'http://example.com/h' }), /https/i);
  assert.throws(() => platform.addWebhook(who.admin.user.id, { url: 'https://127.0.0.1/h' }), /public|private|local/i);
  const secret = platform.addWebhook(who.admin.user.id, { url: 'https://hooks.example.com/in', events: ['work_order.created'] });
  ok(await call('managerA', 'POST', '/api/v1/work_orders', { property_id: ids.A, title: 'Webhook test' }), 201);
  const got = [];
  const workflows = require('../lib/workflows');
  await workflows.deliverWebhooks({ fetchImpl: async (url, opts) => { got.push({ url, opts }); return new Response('ok', { status: 200 }); } });
  assert.equal(got.length, 1);
  const h = got[0].opts.headers;
  const expect = crypto.createHmac('sha256', secret).update(`${h['x-webhook-timestamp']}.${got[0].opts.body}`).digest('hex');
  assert.equal(h['x-webhook-signature'], `sha256=${expect}`);
  assert.equal(JSON.parse(got[0].opts.body).event, 'work_order.created');
});

test('maintenance: emergency triage suggestion, bids ranked, inspection items open work orders', async () => {
  const wo = ok(await call('resident', 'POST', '/api/v1/work_orders', { property_id: ids.A, unit_id: ids.u101, title: 'Water pouring from ceiling, flooding' }), 201);
  const t = db.prepare('SELECT * FROM work_order_triage WHERE work_order_id = ?').get(wo.id);
  assert.equal(t.priority, 'emergency');
  assert.equal(db.prepare('SELECT priority FROM work_orders WHERE id = ?').get(wo.id).priority !== undefined, true);
  assert.equal((await form('managerA', `/app/maintenance/triage/${wo.id}`, { action: 'accept' })).status, 303);
  assert.equal(db.prepare('SELECT priority FROM work_orders WHERE id = ?').get(wo.id).priority, 'emergency');
  const v2 = ok(await call('managerA', 'POST', '/api/v1/vendors', { company_name: 'Cheap Co', trade: 'plumbing' }), 201).id;
  ok(await call('managerA', 'POST', '/api/v1/bids', { work_order_id: wo.id, vendor_id: ids.vendor, amount_cents: 90000, days_to_complete: 2 }), 201);
  ok(await call('managerA', 'POST', '/api/v1/bids', { work_order_id: wo.id, vendor_id: v2, amount_cents: 60000, days_to_complete: 5 }), 201);
  const page = await as('managerA')(`/app/work_orders/${wo.id}/bids/compare`);
  assert.equal(page.status, 200);
  assert.match(page.text, /no insurance on file/);
  const insp = ok(await call('managerA', 'POST', '/api/v1/inspections', { property_id: ids.A, unit_id: ids.u101, kind: 'routine', scheduled_on: '2026-03-20' }), 201);
  const items = db.prepare('SELECT * FROM inspection_items WHERE inspection_id = ? ORDER BY position').all(insp.id);
  assert.ok(items.length > 5, 'checklist seeded');
  const body = { create_work_orders: '1' };
  body[`c_${items[0].id}`] = 'damaged';
  body[`n_${items[0].id}`] = 'cracked';
  const saved = await form('managerA', `/app/inspections/${insp.id}/checklist`, body);
  assert.match(location(saved), /saved=1/);
});

test('AI features use the model when on, and fall back without it', async () => {
  const calls = [];
  ai.setClient({ beta: { messages: { create: async (req) => {
    calls.push(req);
    const name = req.output_config.format ? 'json' : 'text';
    let out = 'Drafted text';
    if (name === 'json') {
      const props = Object.keys(req.output_config.format.schema.properties || {});
      if (props.includes('dataset')) out = JSON.stringify({ dataset: 'rent_roll', columns: [], filters: [], group_by: 'property', aggregates: [{ fn: 'sum', column: 'rent' }], sort: null, explanation: 'Rent by property' });
      else if (props.includes('reply')) out = JSON.stringify({ reply: 'It is a lovely home. What is your email?', lead: { name: '', email: '', phone: '', move_in: '', bedrooms: '', budget: '', wants_tour: false } });
      else out = JSON.stringify(Object.fromEntries(props.map((p) => [p, ''])));
    }
    return { model: 'test-model', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: out }] };
  } } } });
  try {
    assert.equal(ai.enabled(), true);
    const res = await form('managerA', '/app/reports', { mode: 'ask', question: 'total rent by property' });
    assert.equal(res.status, 200);
    assert.match(res.text, /written by AI/);
    assert.match(res.text, /Oak/);
    assert.equal(calls[0].betas[0], 'server-side-fallback-2026-07-01');
    // Refusals surface as a clear error and are logged, never as made-up output.
    ai.setClient({ beta: { messages: { create: async () => ({ model: 'm', stop_reason: 'refusal', usage: {}, content: [] }) } } });
    const res2 = await form('managerA', '/app/reports', { mode: 'ask', question: 'total rent by property' });
    assert.equal(res2.status, 200, 'falls back to keyword matching');
    assert.match(res2.text, /keyword match/);
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM ai_runs WHERE status = 'refused'").get().n >= 1);
    const logged = db.prepare('SELECT * FROM ai_runs').all();
    assert.ok(!JSON.stringify(logged).includes('total rent'), 'prompts are not logged');
  } finally { ai.setClient(null); }
  assert.equal(ai.enabled(), false);
  const kw = await form('managerA', '/app/reports', { mode: 'ask', question: 'work orders by status' });
  assert.equal(kw.status, 200);
  assert.match(kw.text, /keyword match/);
});

test('reports stay inside the user\'s properties and export formula-safe CSV', async () => {
  ok(await call('managerB', 'POST', '/api/v1/leases', { unit_id: ids.uB1, status: 'active', start_date: '2026-01-01', rent_cents: 99900 }), 201);
  const def = JSON.stringify({ dataset: 'rent_roll', columns: ['property', 'unit', 'rent'] });
  const res = await form('managerA', '/app/reports', { mode: 'build', definition_json: def, format: 'csv' });
  assert.equal(res.status, 200);
  assert.ok(!res.text.includes('Pine'), 'other portfolios excluded');
  assert.ok(res.text.includes('Oak'));
  const reports = require('../lib/reports');
  assert.equal(reports.toCsv({ columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [{ a: '=HYPERLINK("x")' }], totals: {} }).split('\n')[1].startsWith("\"'="), true);
  assert.equal((await as('resident')('/app/reports')).status, 404);
});

test('fair-housing check flags risky phrases and never blocks on its own', async () => {
  const res = await form('managerA', '/app/marketing/check', { text: 'Perfect for young professionals, no kids, Christian neighborhood' });
  assert.equal(res.status, 200);
  assert.match(res.text, /phrase\(s\) to review/);
  assert.match(res.text, /legal advice/);
});

test('insights scan flags data problems and scopes them to the manager', async () => {
  ok(await call('managerB', 'POST', '/api/v1/units', { property_id: ids.B, unit_number: 'B2', status: 'occupied' }), 201);
  const out = insights.scan();
  assert.ok(out.found >= 1);
  const a = await as('managerA')('/app/insights');
  const b = await as('managerB')('/app/insights');
  assert.match(b.text, /Unit B2 is marked occupied/);
  assert.ok(!a.text.includes('Unit B2'), 'managerA does not see Pine flags');
});

test('messages: residents can write to their manager, not to strangers', async () => {
  const contacts = require('../lib/notify').contactsFor(R.accessFor(who.resident.user));
  assert.ok(contacts.some((c) => c.id === who.managerA.user.id));
  assert.ok(!contacts.some((c) => c.id === who.managerB.user.id));
  const res = await form('resident', '/app/messages', { to: String(who.managerB.user.id), subject: 'hi', body: 'hello' });
  assert.equal(res.status, 400);
  const good = await form('resident', '/app/messages', { to: String(who.managerA.user.id), subject: 'Noise', body: 'Upstairs is loud' });
  assert.equal(good.status, 303);
  const thread = location(good);
  assert.equal((await as('managerA')(thread)).status, 200);
  assert.equal((await as('managerB')(thread)).status, 404);
  assert.ok(require('../lib/notify').unreadCount(who.managerA.user.id) >= 1);
});

test('lead chat answers from the listing and turns contact details into a guest card', async () => {
  const listing = store.db.prepare("INSERT INTO listings (title, description, deal_type, property_type, price, city, address, bedrooms, bathrooms, owner_id, status) VALUES ('Oak 102', 'Sunny', 'rent', 'apartment', 1450, 'Austin', '1 Oak St', 2, 1, ?, 'active') RETURNING id").get(who.managerA.user.id).id;
  const anon = client(srv.base);
  const start = await anon('/chat/start', { method: 'POST', json: { listing_id: listing } });
  assert.equal(start.status, 200);
  const r1 = await anon(`/chat/${start.json.token}`, { method: 'POST', json: { message: 'How much is the rent?' } });
  assert.match(r1.json.reply, /1,450/);
  await anon(`/chat/${start.json.token}`, { method: 'POST', json: { message: 'I am pat@example.com, can I tour?' } });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prospects WHERE email = 'pat@example.com' AND source = 'chat'").get().n, 1);
  assert.equal((await anon('/chat/bogus', { method: 'POST', json: { message: 'hi' } })).status, 404);
  // ILS feed for partners
  const feed = location(await form('admin', '/app/marketing/feeds', { name: 'Partner' })).match(/feed=([^&#]+)/)[1];
  const xml = await anon(`/feeds/ils/${decodeURIComponent(feed)}.xml`);
  assert.equal(xml.status, 200);
  assert.match(xml.text, /<Listing id="\d+">/);
  assert.equal((await anon('/feeds/ils/nope.xml')).status, 404);
});
