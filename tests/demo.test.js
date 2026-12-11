'use strict';
// Demo data: builds a balanced, working portfolio through the normal code
// paths; the command refuses without --yes and on a database with properties.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const demo = require('../lib/demo');

test('builds a balanced portfolio whose pages work', async () => {
  const admin = makeUser('Dee');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  const counts = demo.build({ ax: R.accessFor(admin.user), userId: admin.user.id, properties: 12 });
  assert.equal(counts.properties, 12);
  assert.ok(counts.units >= 12 && counts.leases > counts.units * 0.7, 'most units are leased');
  assert.ok(counts.charges > 0 && counts.payments > 0 && counts.bills > 0 && counts.work_orders > 0);
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  assert.equal(tb.reduce((s, r) => s + r.debits, 0), tb.reduce((s, r) => s + r.credits, 0), 'debits equal credits');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM property_ownerships').get().n, 12, 'every property has an owner');
  assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM residents WHERE email NOT LIKE '%@example.com'").get().n === 0, 'only example.com emails');
  const srv = await startServer();
  const a = client(srv.base, admin.token);
  for (const p of ['/app', '/app/properties', '/app/collections', '/app/accounting/statements', '/app/settings/history', '/app/maintenance']) {
    assert.equal((await a(p)).status, 200, p);
  }
  await srv.close();
  // The same seed gives the same numbers.
  const x = demo.rng(7); const y = demo.rng(7);
  assert.deepEqual([x.next(), x.int(1, 9), x.pick(['a', 'b', 'c'])], [y.next(), y.int(1, 9), y.pick(['a', 'b', 'c'])]);
});

test('the command needs --yes and an empty database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-demo-'));
  const run = (...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'scripts', 'demo.js'), ...args], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
  let out = run();
  assert.equal(out.status, 1);
  assert.match(out.stderr, /--yes/);
  out = run('--yes', '--properties', '2');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /properties: 2/);
  out = run('--yes', '--properties', '2');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /already has 2 properties/);
});
