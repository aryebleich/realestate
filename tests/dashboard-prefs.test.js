'use strict';
// Dashboard choices: hide boxes, move them, go back to the standard layout;
// choices are per person and only boxes that apply are listed or drawn.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const DP = require('../lib/dashboard-prefs');

const { db } = store;
let srv; let admin; let other; let tenant;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const pos = (html, s) => html.indexOf(s);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Dora'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  other = makeUser('Dan'); store.setUserRole(other.user.id, 'admin'); other.user.role = 'admin';
  const adm = R.accessFor(admin.user);
  const P = R.create(adm, 'properties', { name: 'Choice Court', property_type: 'multifamily', address_line1: '4 Pick St', city: 'Utica', state: 'NY' });
  R.create(adm, 'tasks', { property_id: P.id, title: 'Soon task', due_on: inDays(1) });
  tenant = makeUser('Tina');
  R.grantRole(tenant.user.id, 'resident');
});
test.after(() => srv.close());

test('the standard dashboard, then hide, move and reset', async () => {
  const c = client(srv.base, admin.token);
  let html = (await c('/app')).text;
  assert.ok(pos(html, 'Set up your portfolio') > -1 && pos(html, 'Set up your portfolio') < pos(html, '<h2>Next 7 days</h2>'), 'standard order');
  assert.match(html, /href="\/app\/my-dashboard"/);

  const page = (await c('/app/my-dashboard')).text;
  for (const label of ['Set up your portfolio', 'Next 7 days', 'Portfolio figures', 'Recent work orders', 'Recent payments']) assert.match(page, new RegExp(label));
  assert.doesNotMatch(page, /Leases ending soon/, 'shown inside the portfolio figures for admins, so not listed');

  // Move "Next 7 days" to the top and hide recent payments.
  const keep = ['setup', 'week', 'figures', 'work'];
  let r = await c('/app/my-dashboard', { method: 'POST', form: new URLSearchParams([...keep.map((k) => ['show', k]), ['move', 'week:up']]) });
  assert.equal(r.status, 303);
  html = (await c('/app')).text;
  assert.ok(pos(html, '<h2>Next 7 days</h2>') < pos(html, 'Set up your portfolio'), 'moved up');
  assert.doesNotMatch(html, /<h2>Recent payments<\/h2>/);
  assert.match(html, /<h2>Recent work orders<\/h2>/);
  assert.deepEqual(DP.get(admin.user.id).order.slice(0, 2), ['week', 'setup']);

  // Someone else's dashboard is unchanged.
  const o = (await client(srv.base, other.token)('/app')).text;
  assert.match(o, /<h2>Recent payments<\/h2>/);

  r = await c('/app/my-dashboard', { method: 'POST', form: { reset: '1' } });
  assert.equal(r.status, 303);
  html = (await c('/app')).text;
  assert.match(html, /<h2>Recent payments<\/h2>/);
  assert.ok(pos(html, 'Set up your portfolio') < pos(html, '<h2>Next 7 days</h2>'));
});

test('choices for boxes that do not apply are kept; new boxes find their place', () => {
  DP.save(tenant.user.id, { order: ['payments', 'work'], hidden: ['week'] });
  const p = DP.get(tenant.user.id);
  assert.deepEqual(p.order, ['setup', 'week', 'figures', 'attention', 'ending', 'payments', 'work']);
  const lay = DP.layout(tenant.user.id, { setup: null, week: null, canReport: false }, null);
  assert.deepEqual(lay.order, ['figures', 'payments', 'work']);
  assert.deepEqual(DP.move(['a', 'x', 'b'], 'b', 'up', ['a', 'b']), ['b', 'x', 'a']);
  assert.deepEqual(DP.move(['a', 'b'], 'a', 'up', ['a', 'b']), ['a', 'b'], 'the first box cannot go higher');
  db.prepare("UPDATE user_prefs SET dashboard_json = '{\"order\":\"bad\",\"hidden\":[\"nope\",\"work\"]}' WHERE user_id = ?").run(tenant.user.id);
  assert.deepEqual(DP.get(tenant.user.id).hidden, ['work']);
});

test('switching back to all views keeps dashboard choices', async () => {
  DP.save(admin.user.id, { order: DP.KEYS, hidden: ['payments'] });
  require('../lib/nav').setView(R.accessFor(admin.user), 'all');
  assert.deepEqual(DP.get(admin.user.id).hidden, ['payments']);
  DP.reset(admin.user.id);
});
