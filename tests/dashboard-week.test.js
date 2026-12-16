'use strict';
// Dashboard "Next 7 days": the coming week's calendar, by role, with a day
// either side so the device's own date can pick the 7 days.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');

const { db } = store;
let srv; let admin; let adm; let agentU; let tenant; let P;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const dayBlock = (html, date) => { const m = html.match(new RegExp(`<li class="week-day" data-week-day="${date}"[^>]*>([\\s\\S]*?)</ul>`)); return m ? m[0] : null; };

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Wes'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Week Place', property_type: 'multifamily', address_line1: '7 Week Rd', city: 'Rome', state: 'NY' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '3C', status: 'occupied' });
  R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: inDays(2), end_date: '2099-12-31', rent_cents: 80000 });
  R.create(adm, 'property_policies', { property_id: P.id, carrier: 'Weekly Mutual', renews_on: inDays(4) });
  R.create(adm, 'tasks', { property_id: P.id, title: 'Far off to-do', due_on: inDays(20) });
  R.create(adm, 'tasks', { property_id: P.id, title: 'Next week edge', due_on: inDays(8) });
  for (let i = 0; i < 7; i += 1) R.create(adm, 'tasks', { property_id: P.id, title: `Busy ${i}`, due_on: inDays(5) });
  agentU = makeUser('Wanda');
  staff.assign(adm, agentU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(agentU.user.id, P.id);
  R.create(R.accessFor(agentU.user), 'my_events', { title: 'Open house prep', starts_on: inDays(1) });
  tenant = makeUser('Wyatt');
  R.grantRole(tenant.user.id, 'resident');
});
test.after(() => srv.close());

test('the admin dashboard lists the coming week, with a day either side hidden', async () => {
  const html = (await client(srv.base, admin.token)('/app')).text;
  assert.match(html, /<h2>Next 7 days<\/h2>/);
  assert.match(dayBlock(html, inDays(2)), /Lease starts/);
  assert.match(dayBlock(html, inDays(4)), /Insurance renews: Weekly Mutual/);
  assert.doesNotMatch(dayBlock(html, inDays(2)), / hidden>/);
  assert.match(dayBlock(html, inDays(8)), /data-week-day="[^"]+" data-count="1" hidden>/, 'the extra day is sent but hidden');
  assert.doesNotMatch(html, /Far off to-do/);
  const busy = dayBlock(html, inDays(5));
  assert.equal((busy.match(/Busy \d/g) || []).length, 5, 'up to five a day');
  assert.match(busy, /\+2 more/);
  assert.match(html, /<p class="muted week-empty" hidden>/);
});

test('staff see their role and their own events; residents get no week box', async () => {
  const html = (await client(srv.base, agentU.token)('/app')).text;
  assert.match(html, /Next 7 days/);
  assert.match(html, /Open house prep/);
  assert.match(html, /Lease starts/);
  assert.doesNotMatch(html, /Weekly Mutual/);
  assert.doesNotMatch((await client(srv.base, admin.token)('/app')).text, /Open house prep/, "not someone else's event");
  const t = await client(srv.base, tenant.token)('/app');
  assert.doesNotMatch(t.text, /data-week/);
});
