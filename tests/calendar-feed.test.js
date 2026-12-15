'use strict';
// The private calendar subscription link: shown once, stored as a hash,
// follows the person's current role, and stops working when replaced or
// turned off.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const CF = require('../lib/calendar-feed');

const { db } = store;
let srv; let adm; let agentU; let tenant; let P;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const linkIn = (html) => { const m = html.match(/value="(https:\/\/realestate\.test\/feeds\/calendar\/([A-Za-z0-9_-]{32})\.ics)"/); return m ? { url: m[1], token: m[2] } : null; };
const unfold = (t) => t.replace(/\r\n /g, '');

test.before(async () => {
  srv = await startServer();
  const admin = makeUser('Ada'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Feed Flats, East', property_type: 'multifamily', address_line1: '5 Feed St', city: 'Erie', state: 'PA' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '2B', status: 'occupied' });
  R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: inDays(5), end_date: '2099-12-31', rent_cents: 90000 });
  R.create(adm, 'property_policies', { property_id: P.id, carrier: 'Secret Mutual', renews_on: inDays(9) });
  agentU = makeUser('Aggie');
  staff.assign(adm, agentU.user.id, { role_id: roleId('leasing_agent') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(agentU.user.id, P.id);
  tenant = makeUser('Tom');
  R.grantRole(tenant.user.id, 'resident');
});
test.after(() => srv.close());

test('making a link shows it once, and the feed follows the role', async () => {
  const agent = client(srv.base, agentU.token);
  assert.doesNotMatch((await agent('/app/calendar')).text, /feeds\/calendar\//, 'no link before one is made');
  const made = await agent('/app/calendar/feed', { method: 'POST', form: { action: 'new' } });
  assert.equal(made.status, 200);
  const link = linkIn(made.text);
  assert.ok(link, 'the new link is on the page');
  const row = db.prepare('SELECT token_hash FROM calendar_feeds WHERE user_id = ?').get(agentU.user.id);
  assert.notEqual(row.token_hash, link.token, 'only a hash is stored');
  assert.equal(linkIn((await agent('/app/calendar')).text), null, 'the link is not shown again');

  const feed = await client(srv.base)(`/feeds/calendar/${link.token}.ics`);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /^text\/calendar/);
  const body = unfold(feed.text);
  assert.match(body, /^BEGIN:VCALENDAR\r\n/);
  assert.match(body, /END:VCALENDAR\r\n$/);
  assert.match(body, new RegExp(`DTSTART;VALUE=DATE:${inDays(5).replace(/-/g, '')}`));
  assert.match(body, /SUMMARY:Lease starts/);
  assert.match(body, /DESCRIPTION:Feed Flats\\, East · Unit 2B/, 'commas are escaped');
  assert.match(body, /URL:https:\/\/realestate\.test\/app\/leases\/\d+/);
  assert.doesNotMatch(body, /Secret Mutual/, "a leasing agent's feed has no owner's finances");
  for (const line of feed.text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
  assert.equal(CF.status(agentU.user.id).use_count, 1);
  assert.match((await agent('/app/calendar')).text, /last checked it on/);
});

test('a new link replaces the old; turning it off ends it', async () => {
  const agent = client(srv.base, agentU.token);
  const first = linkIn((await agent('/app/calendar/feed', { method: 'POST', form: { action: 'new' } })).text);
  const second = linkIn((await agent('/app/calendar/feed', { method: 'POST', form: { action: 'new' } })).text);
  assert.notEqual(first.token, second.token);
  assert.equal((await client(srv.base)(`/feeds/calendar/${first.token}.ics`)).status, 404);
  assert.equal((await client(srv.base)(`/feeds/calendar/${second.token}.ics`)).status, 200);
  const off = await agent('/app/calendar/feed', { method: 'POST', form: { action: 'off' } });
  assert.equal(off.status, 303);
  assert.equal((await client(srv.base)(`/feeds/calendar/${second.token}.ics`)).status, 404);
  assert.equal(CF.status(agentU.user.id), null);
  assert.equal((await client(srv.base)('/feeds/calendar/not-a-token.ics')).status, 404);
});

test('a link stops working when the person no longer has a calendar', async () => {
  const token = CF.create(agentU.user.id);
  assert.equal((await client(srv.base)(`/feeds/calendar/${token}.ics`)).status, 200);
  staff.removeFromTeam(adm, agentU.user.id);
  assert.equal((await client(srv.base)(`/feeds/calendar/${token}.ics`)).status, 404);
  // Residents cannot make one.
  assert.equal((await client(srv.base, tenant.token)('/app/calendar/feed', { method: 'POST', form: { action: 'new' } })).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM calendar_feeds WHERE user_id = ?').get(tenant.user.id).n, 0);
});

test('iCalendar text: escaping and folding', () => {
  assert.equal(CF.esc('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  const long = `SUMMARY:${'é'.repeat(60)}`;
  const folded = CF.fold(long);
  for (const line of folded.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.equal(unfold(folded), long);
  assert.equal(CF.fold('SHORT'), 'SHORT');
});
