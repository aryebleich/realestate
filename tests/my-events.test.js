'use strict';
// Personal events: only the person sees them (admins included), they show on
// the person's calendar and subscription link, and reminders go once.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const Cal = require('../lib/calendar');
const CF = require('../lib/calendar-feed');
const ME = require('../lib/my-events');

const { db } = store;
let srv; let admin; let adm; let agentU; let agent; let tenant; let P;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const notes = (uid) => db.prepare("SELECT title, body, link FROM notifications WHERE user_id = ? AND kind = 'my_event' ORDER BY id").all(uid);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Abe'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Event Hall', property_type: 'multifamily', address_line1: '1 Event Way', city: 'Troy', state: 'NY' });
  agentU = makeUser('Ann');
  staff.assign(adm, agentU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(agentU.user.id, P.id);
  agent = R.accessFor(agentU.user);
  tenant = makeUser('Ted');
  R.grantRole(tenant.user.id, 'resident');
});
test.after(() => srv.close());

test('a personal event is seen only by the person who made it', () => {
  const e = R.create(agent, 'my_events', { title: 'Dentist', starts_on: inDays(3), start_time: '09:30', property_id: P.id });
  assert.equal(e.created_by, agentU.user.id);
  assert.equal(R.get(adm, 'my_events', e.id), null, 'not even an admin sees it');
  assert.equal(R.list(adm, 'my_events', {}).total, 0);
  const mine = Cal.events(agent, inDays(0), inDays(10)).filter((x) => x.type === 'mine');
  assert.deepEqual(mine.map((x) => [x.date, x.title, x.time, x.sub]), [[inDays(3), 'Dentist', '09:30', 'Event Hall']]);
  assert.equal(Cal.events(adm, inDays(0), inDays(10)).filter((x) => x.type === 'mine').length, 0);
  assert.ok(Cal.typesFor(agent).some((t) => t.key === 'mine'), 'the filter offers My events');
  assert.equal(Cal.events(agent, inDays(0), inDays(10), { types: ['lease_start'] }).filter((x) => x.type === 'mine').length, 0);
});

test('checks: last day, time, and who may add events', () => {
  assert.throws(() => R.create(agent, 'my_events', { title: 'X', starts_on: inDays(5), ends_on: inDays(4) }), /last day: must be on or after/);
  assert.throws(() => R.create(agent, 'my_events', { title: 'X', starts_on: inDays(5), start_time: '25:00' }), /use HH:MM/);
  assert.throws(() => R.create(R.accessFor(tenant.user), 'my_events', { title: 'X', starts_on: inDays(5) }), /permission/);
});

test('an event over several days: each day on the calendar, one entry in the link', () => {
  const e = R.create(agent, 'my_events', { title: 'Conference, Day 1-3', starts_on: inDays(20), ends_on: inDays(22) });
  const days = Cal.events(agent, inDays(0), inDays(30)).filter((x) => x.href === `/app/my_events/${e.id}`);
  assert.deepEqual(days.map((x) => x.date), [inDays(20), inDays(21), inDays(22)]);
  // A range that starts in the middle still shows the rest.
  assert.deepEqual(Cal.events(agent, inDays(21), inDays(30)).filter((x) => x.href === `/app/my_events/${e.id}`).map((x) => x.date), [inDays(21), inDays(22)]);
  const ics = CF.ics(agent, { publicBaseUrl: 'https://realestate.test', siteName: 'Test' }).replace(/\r\n /g, '');
  const blocks = ics.split('BEGIN:VEVENT').filter((b) => b.includes('SUMMARY:Conference\\, Day 1-3'));
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], new RegExp(`DTSTART;VALUE=DATE:${inDays(20).replace(/-/g, '')}`));
  assert.match(blocks[0], new RegExp(`DTEND;VALUE=DATE:${inDays(23).replace(/-/g, '')}`));
  assert.match(ics, /SUMMARY:09:30 Dentist/);
});

test('reminders go once, and again after the date changes', () => {
  const e = R.create(agent, 'my_events', { title: 'Renew license', starts_on: inDays(1), remind: '1_day_before', notes: 'Bring the form' });
  R.create(agent, 'my_events', { title: 'Far away', starts_on: inDays(30), remind: '1_week_before' });
  R.create(agent, 'my_events', { title: 'No reminder', starts_on: inDays(1) });
  assert.equal(ME.remind(), 1);
  const sent = notes(agentU.user.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Reminder: Renew license');
  assert.match(sent[0].body, /Bring the form/);
  assert.equal(sent[0].link, `/app/my_events/${e.id}`);
  assert.equal(ME.remind(), 0, 'not twice');
  R.update(agent, 'my_events', e.id, { starts_on: inDays(2) });
  assert.equal(ME.remind(), 0, 'two days away with a one-day reminder');
  assert.equal(ME.remind(new Date(Date.now() + 864e5)), 1, 'a day later it goes again');
  // Past events are never reminded.
  R.create(agent, 'my_events', { title: 'Yesterday', starts_on: inDays(-1), remind: 'on_the_day' });
  assert.equal(ME.remind(), 0);
});

test('pages: add from the calendar; residents have none', async () => {
  const c = client(srv.base, agentU.token);
  const cal = await c('/app/calendar');
  assert.match(cal.text, /href="\/app\/my_events\/new"/);
  assert.equal((await c('/app/my_events/new')).status, 200);
  const made = await c('/app/my_events', { method: 'POST', form: { title: 'Team lunch', starts_on: inDays(4), start_time: '12:00', remind: 'none' } });
  assert.equal(made.status, 303);
  assert.ok(db.prepare("SELECT 1 FROM my_events WHERE title = 'Team lunch' AND created_by = ?").get(agentU.user.id));
  const other = db.prepare("SELECT id FROM my_events WHERE title = 'Dentist'").get().id;
  assert.notEqual((await client(srv.base, admin.token)(`/app/my_events/${other}`)).status, 200, "an admin cannot open someone's event");
  const t = await client(srv.base, tenant.token)('/app/my_events', { method: 'POST', form: { title: 'Sneaky', starts_on: inDays(4) } });
  assert.notEqual(t.status, 303, 'a resident cannot add events');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM my_events WHERE title = 'Sneaky'").get().n, 0);
  assert.doesNotMatch((await client(srv.base, tenant.token)('/app')).text, /href="\/app\/my_events"/, 'no menu item for residents');
  assert.match((await c('/app')).text, /href="\/app\/my_events"/);
});
