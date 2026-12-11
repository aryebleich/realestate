'use strict';
// Backups: consistent snapshots that pass a check, rotation, the admin page,
// downloads for admins only, and restoring with the server command.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const B = require('../lib/backup');

let srv; let admin; let mgr;
test.before(async () => {
  srv = await startServer();
  admin = makeUser('Bea');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  R.create(R.accessFor(admin.user), 'properties', { name: 'Kept Place', property_type: 'multifamily', address_line1: '1 Keep', city: 'Erie', state: 'PA' });
  mgr = makeUser('Mo');
  staff.assign(R.accessFor(admin.user), mgr.user.id, { role_id: store.db.prepare("SELECT id FROM staff_roles WHERE key = 'property_manager'").get().id, all_properties: '1' });
});
test.after(() => srv.close());

test('a backup is a checked, compressed copy; admins make, check and download them', async () => {
  const info = await B.create({ kind: 'manual' });
  assert.match(info.name, /^db-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-manual\.db\.gz$/);
  assert.equal(info.check.ok, true);
  assert.equal(info.check.counts.properties, 1);
  const raw = zlib.gunzipSync(fs.readFileSync(path.join(B.dir(), info.name)));
  assert.equal(raw.subarray(0, 15).toString(), 'SQLite format 3');
  assert.equal((await B.verify(info.name)).ok, true);
  assert.equal(B.resolve('../realestate.db'), null, 'only backup names, never paths');
  assert.equal(B.resolve('db-2020-01-01T00-00-00Z-manual.db.gz'), null);

  const a = client(srv.base, admin.token);
  const page = (await a('/app/settings/backups')).text;
  assert.match(page, /Backups/);
  assert.match(page, /Passed/);
  assert.match(page, new RegExp(info.name.replace(/\./g, '\\.')));
  let res = await a('/app/settings/backups', { method: 'POST' });
  assert.match(decodeURIComponent(res.headers.get('location')), /Backup made and checked/);
  res = await a(`/app/settings/backups/${info.name}/check`, { method: 'POST' });
  assert.match(decodeURIComponent(res.headers.get('location')), /passes the integrity check/);
  const dl = await a(`/app/settings/backups/${info.name}/download`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal((await a('/app/settings/backups/..%2Frealestate.db/download')).status, 404);
  const m = client(srv.base, mgr.token);
  for (const p of ['/app/settings/backups', `/app/settings/backups/${info.name}/download`]) assert.equal((await m(p)).status, 404, p);
  assert.equal((await m('/app/settings/backups', { method: 'POST' })).status, 404);
});

test('rotation keeps 7 daily, 4 weekly, 6 monthly, recent manual and 5 pre-update copies', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const items = [];
  for (let d = 0; d < 400; d++) {
    const t = new Date(now.getTime() - d * 86400000).toISOString();
    items.push({ name: `daily-${d}`, kind: 'daily', created_at: t });
  }
  items.push({ name: 'manual-new', kind: 'manual', created_at: new Date(now.getTime() - 3 * 86400000).toISOString() });
  items.push({ name: 'manual-old', kind: 'manual', created_at: new Date(now.getTime() - 40 * 86400000).toISOString() });
  for (let i = 0; i < 8; i++) items.push({ name: `mig-${i}`, kind: 'migration', created_at: new Date(now.getTime() - i * 86400000).toISOString() });
  items.sort((x, y) => (x.created_at < y.created_at ? 1 : -1));
  const gone = new Set(B.plan(items, now));
  const kept = items.filter((b) => !gone.has(b.name));
  for (let d = 0; d < 7; d++) assert.ok(!gone.has(`daily-${d}`), `day ${d} kept`);
  const dailyKept = kept.filter((b) => b.kind === 'daily');
  assert.ok(dailyKept.length >= 7 && dailyKept.length <= 7 + 4 + 6, `kept ${dailyKept.length}`);
  const months = new Set(dailyKept.map((b) => b.created_at.slice(0, 7)));
  assert.equal(months.size, 6, 'one per month for 6 months');
  assert.ok(!gone.has('manual-new') && gone.has('manual-old'));
  assert.equal(kept.filter((b) => b.kind === 'migration').length, 5);
});

test('the restore command puts a backup back and keeps the current database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-restore-'));
  const env = { ...process.env, DATA_DIR: dir };
  const node = (code) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], { env, encoding: 'utf8', cwd: path.join(__dirname, '..') });
  const count = () => Number(node("const s=require('./db');console.log(s.db.prepare('SELECT COUNT(*) AS n FROM owners').get().n)").stdout.trim().split('\n').pop());
  const made = node(`const s=require('./db');s.db.prepare("INSERT INTO owners (name) VALUES ('First')").run();require('./lib/backup').create({kind:'manual'}).then(i=>console.log('NAME '+i.name))`);
  const name = made.stdout.match(/NAME (\S+)/)[1];
  node(`const s=require('./db');s.db.prepare("INSERT INTO owners (name) VALUES ('Second')").run()`);
  assert.equal(count(), 2);
  const run = (...a) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'scripts', 'restore.js'), ...a], { env, encoding: 'utf8' });
  let out = run(name);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /--yes/);
  assert.equal(run('../realestate.db', '--yes').status, 1);
  out = run(name, '--yes');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Restored/);
  assert.equal(count(), 1, 'back to the backup');
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((n) => n.startsWith('before-restore-')), 'the replaced database is kept');
  assert.match(run('--list').stdout, /before-restore-/);
});
