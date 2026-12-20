'use strict';
// The public "landlord problems we solve" page: ten problems, each pointing at
// a workspace page that exists; linked from the header, footer and homepage.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const store = require('../db');
const R = require('../lib/resources');
const { PAINS } = require('../lib/solutions');

let srv; let admin;
test.before(async () => {
  srv = await startServer();
  admin = makeUser('Sol'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  R.create(R.accessFor(admin.user), 'properties', { name: 'Solution Flats', property_type: 'multifamily', address_line1: '1 Fix St', city: 'Troy', state: 'NY' });
});
test.after(() => srv.close());

test('ten problems, each with fixes and a place to find them', async () => {
  assert.equal(PAINS.length, 10);
  assert.equal(new Set(PAINS.map((p) => p.key)).size, 10);
  for (const p of PAINS) assert.ok(p.title && p.pain && p.fixes.length >= 3 && p.where && p.href.startsWith('/app'), p.key);
  const page = await client(srv.base)('/solutions');
  assert.equal(page.status, 200);
  for (const p of PAINS) assert.ok(page.text.includes(`id="${p.key}"`), p.key);
  assert.match(page.text, /attorney review/);
  const home = (await client(srv.base)('/')).text;
  assert.match(home, /href="\/solutions#late-rent"/);
  assert.match(home, /href="\/solutions"/);
});

test('every "find it" link opens for an admin', async () => {
  const c = client(srv.base, admin.token);
  for (const p of PAINS) {
    const res = await c(p.href.split('#')[0]);
    assert.equal(res.status, 200, `${p.key}: ${p.href}`);
  }
});
