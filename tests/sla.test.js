'use strict';
// Repair time targets: due times stamped from the targets (portfolio or a
// property's own), the first answer, priority changes, late and on-time
// states, alerts once per job, the page, and who may change targets.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const SLA = require('../lib/sla');

const { db } = store;
let srv; let admin; let adm; let P; let P2; let mgr; let vendor;
const H = 3600000;
let now = Date.parse('2026-12-01T12:00:00Z');

test.before(async () => {
  SLA.clock.now = () => now;
  srv = await startServer();
  admin = makeUser('Sloane'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Target Towers', property_type: 'multifamily', address_line1: '1 Clock St', city: 'Utica', state: 'NY' });
  P2 = R.create(adm, 'properties', { name: 'Other Place', property_type: 'multifamily', address_line1: '2 Clock St', city: 'Utica', state: 'NY' });
  vendor = R.create(adm, 'vendors', { company_name: 'Quick Plumbing' });
  mgr = makeUser('Mo'); R.grantRole(mgr.user.id, 'property_manager');
  db.prepare('INSERT INTO property_staff (property_id, user_id) VALUES (?, ?)').run(P.id, mgr.user.id);
});
test.after(() => { srv.close(); SLA.clock.now = () => Date.now(); });

const wo = (data) => R.create(adm, 'work_orders', { property_id: P.id, title: 'Job', ...data });
const at = (h) => SLA.sqlTime(now + h * H);

test('due times come from the targets; answering and finishing are timed', () => {
  const w = wo({ title: 'Burst pipe', priority: 'emergency' });
  const row = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(w.id);
  assert.equal(row.respond_due_at, at(1));
  assert.equal(row.finish_due_at, at(24));
  assert.equal(row.responded_at, null);
  assert.equal(SLA.state(row).respond.status, 'open');
  // 50 minutes in, less than a quarter of the hour is left.
  assert.equal(SLA.state(row, now + 50 * 60000).respond.status, 'soon');
  assert.equal(SLA.state(row, now + 2 * H).respond.status, 'overdue');
  assert.equal(SLA.words(SLA.state(row, now + 2 * H).respond), '1 h overdue');
  // Assigning a contractor 30 minutes in answers it on time.
  now += 30 * 60000;
  R.update(adm, 'work_orders', w.id, { vendor_id: vendor.id });
  let r2 = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(w.id);
  assert.equal(r2.status, 'assigned');
  assert.ok(r2.responded_at);
  assert.equal(SLA.state(r2).respond.status, 'met');
  // Finished 30 hours after opening: late.
  now += 30 * H;
  R.update(adm, 'work_orders', w.id, { status: 'completed' });
  r2 = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(w.id);
  const st = SLA.state(r2);
  assert.equal(st.finish.status, 'late');
  assert.match(SLA.words(st.finish), /^6 h 30 min late$|^6 h late$|late$/);
  now -= 30 * H + 30 * 60000;
});

test('a property can have its own targets; a priority change moves the due times', () => {
  assert.throws(() => SLA.saveTargets(P.id, { high: { respond_hours: '10', finish_hours: '5' } }), /cannot be shorter/);
  SLA.saveTargets(P.id, { high: { respond_hours: '2', finish_hours: '48' }, emergency: { respond_hours: '', finish_hours: '' } }, admin.user.id);
  const t = SLA.targetsFor(P.id);
  assert.deepEqual(t.high, { respond_hours: 2, finish_hours: 48, own: true });
  assert.equal(t.emergency.own, false);
  assert.equal(SLA.targetsFor(P2.id).high.respond_hours, 4);
  const w = wo({ title: 'Leaky tap', priority: 'low' });
  assert.equal(db.prepare('SELECT finish_due_at FROM work_orders WHERE id = ?').get(w.id).finish_due_at, at(336));
  now += H;
  R.update(adm, 'work_orders', w.id, { priority: 'high' });
  // From when it was opened, with this property's high targets.
  const row = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(w.id);
  assert.equal(row.respond_due_at, SLA.sqlTime(now - H + 2 * H));
  assert.equal(row.finish_due_at, SLA.sqlTime(now - H + 48 * H));
  now -= H;
  R.update(adm, 'work_orders', w.id, { status: 'cancelled' });
  assert.equal(SLA.state(db.prepare('SELECT * FROM work_orders WHERE id = ?').get(w.id)).worst, 'none');
  SLA.clearTargets(P.id);
  assert.equal(SLA.targetsFor(P.id).high.own, false);
});

test('late jobs notify staff once; the page lists them and the last 90 days', async () => {
  const w = wo({ title: 'No heat in 4B', priority: 'high' });
  const before = now;
  now += 5 * H;
  const first = SLA.alerts();
  assert.ok(first.sent >= 2); // the admin and the property's manager
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'sla' AND link = ?").get(mgr.user.id, `/app/work_orders/${w.id}`));
  assert.equal(SLA.alerts().sent, 0);
  const a = client(srv.base, admin.token);
  const page = await a('/app/maintenance/sla');
  assert.equal(page.status, 200);
  assert.match(page.text, /No heat in 4B/);
  assert.match(page.text, /1 h overdue/);
  assert.match(page.text, /not answered in time/);
  assert.match(page.text, /Quick Plumbing/);
  assert.match(page.text, /needs attorney review/);
  const detail = await a(`/app/work_orders/${w.id}`);
  assert.match(detail.text, /Time targets/);
  assert.match(detail.text, /overdue/);
  now = before;
});

test('only admins change portfolio targets; managers change their own properties', async () => {
  const m = client(srv.base, mgr.token);
  const form = Object.fromEntries(SLA.PRIORITIES.flatMap((p) => [[`${p}_respond`, '3'], [`${p}_finish`, '30']]));
  assert.equal((await m('/app/maintenance/sla/targets', { method: 'POST', form })).status, 403);
  assert.equal((await m('/app/maintenance/sla/targets', { method: 'POST', form: { ...form, property_id: P2.id } })).status, 403);
  const ok = await m('/app/maintenance/sla/targets', { method: 'POST', form: { ...form, property_id: P.id } });
  assert.equal(ok.status, 303);
  assert.match(ok.headers.get('location'), /saved=1/);
  assert.equal(SLA.targetsFor(P.id).normal.finish_hours, 30);
  const bad = await m('/app/maintenance/sla/targets', { method: 'POST', form: { ...form, normal_finish: '1', property_id: P.id } });
  assert.match(decodeURIComponent(bad.headers.get('location')), /cannot be shorter/);
  assert.equal((await m('/app/maintenance/sla')).status, 200);
  const a = client(srv.base, admin.token);
  const base = await a('/app/maintenance/sla/targets', { method: 'POST', form: { ...form, emergency_respond: '2' } });
  assert.match(base.headers.get('location'), /saved=1/);
  assert.equal(SLA.targetsFor(null).emergency.respond_hours, 2);
});
