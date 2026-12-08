'use strict';
// The workspace overview: welcome page for new accounts, setup checklist and
// activity feeds for managers, all limited to what the person may see.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');

let srv;
test.before(async () => { srv = await startServer(); });
test.after(() => srv.close());

test('a new account gets a welcome page instead of a dead end', async () => {
  const u = makeUser('Newbie');
  const page = await client(srv.base, u.token)('/app');
  assert.equal(page.status, 200);
  assert.match(page.text, /Joining a property team\?/);
  assert.match(page.text, /href="\/listings"/);
  assert.ok(page.text.includes(u.user.email));
});

test('a manager sees the setup checklist, then feeds scoped to their properties', async () => {
  const m = makeUser('Mona'); R.grantRole(m.user.id, 'property_manager');
  const other = makeUser('Otto'); R.grantRole(other.user.id, 'property_manager');
  const go = client(srv.base, m.token);
  let page = await go('/app');
  assert.match(page.text, /Set up your portfolio/);
  assert.match(page.text, /0 of 5 done/);

  const ax = R.accessFor(m.user);
  const p = R.create(ax, 'properties', { name: 'Birch Row', address_line1: '2 Birch', city: 'Austin' });
  const u = R.create(ax, 'units', { property_id: p.id, unit_number: '7', status: 'occupied' });
  R.create(ax, 'work_orders', { property_id: p.id, unit_id: u.id, title: 'Leaky faucet in bath' });
  const oax = R.accessFor(other.user);
  const op = R.create(oax, 'properties', { name: 'Hidden Hall', address_line1: '9 Hidden', city: 'Austin' });
  R.create(oax, 'work_orders', { property_id: op.id, title: 'Secret boiler job' });

  page = await go('/app');
  assert.match(page.text, /2 of 5 done/);
  assert.match(page.text, /Leaky faucet in bath/);
  assert.doesNotMatch(page.text, /Secret boiler job/, 'other managers\' work stays hidden');
  assert.match(page.text, /Good (morning|afternoon|evening), Mona/);

  const dash = await go('/app/dashboard');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Collection rate/);
  assert.match(dash.text, /Net operating income/);
});
