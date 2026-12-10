'use strict';
// HOA and association violations: rules, cure dates, notices, hearings, fines
// on the ledger (which must balance), resident responses, reminders and roles.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser, SESSION_COOKIE } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const V = require('../lib/violations');

let srv; let admin; let adm; let pm; let P; let P2; let unit; let lease; let home; let neighbor; let ownerU;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Hana');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Willow Creek HOA', property_type: 'hoa', address_line1: '1 Willow', city: 'Boise', state: 'ID' });
  P2 = R.create(adm, 'properties', { name: 'Other Place', property_type: 'multifamily', address_line1: '2 Oak', city: 'Boise', state: 'ID' });
  unit = R.create(adm, 'units', { property_id: P.id, unit_number: '14', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: unit.id, status: 'active', start_date: '2024-01-01', end_date: '2030-12-31', rent_cents: 30000 });
  home = makeUser('Hugo');
  const r = R.create(adm, 'residents', { first_name: 'Hugo', last_name: 'Hale', email: 'hugo-hoa@example.com' });
  store.db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(home.user.id, r.id);
  R.grantRole(home.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  neighbor = makeUser('Nell');
  R.grantRole(neighbor.user.id, 'resident');
  pm = makeUser('Pia');
  staff.assign(adm, pm.user.id, { role_id: roleId('property_manager') });
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(pm.user.id, P.id);
  ownerU = makeUser('Olga');
  R.grantRole(ownerU.user.id, 'owner');
  const o = R.create(adm, 'owners', { name: 'Olga Holdings', email: 'olga-hoa@example.com' });
  store.db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(ownerU.user.id, o.id);
  R.setPropertyOwner(adm, P.id, { owner_id: o.id, ownership_pct: 100 });
});
test.after(() => srv.close());

test('the built-in property manager role gets the new HOA section', () => {
  const perms = JSON.parse(store.db.prepare("SELECT permissions FROM staff_roles WHERE key = 'property_manager'").get().permissions);
  assert.equal(perms.associations, 'edit');
  assert.equal(R.accessFor(pm.user).level('associations'), 'edit');
});

test('rules: admins add rules for every property; managers for theirs; cure date comes from the rule', async () => {
  const m = client(srv.base, pm.token);
  let res = await m('/app/violations/rules', { method: 'POST', form: { title: 'Global rule', cure_days: '10' } });
  assert.match(loc(res), /Only admins add rules for every property/);
  res = await m('/app/violations/rules', { method: 'POST', form: { property_id: String(P.id), code: 'CC&R 4.2', title: 'Trash bins out of sight', cure_days: '7', default_fine: '50' } });
  assert.match(loc(res), /saved=1/);
  res = await m('/app/violations/rules', { method: 'POST', form: { property_id: String(P2.id), title: 'Not mine' } });
  assert.match(loc(res), /do not manage/);
  const rule = store.db.prepare("SELECT * FROM violation_rules WHERE title = 'Trash bins out of sight'").get();
  assert.equal(rule.default_fine_cents, 5000);
  res = await m('/app/violations', { method: 'POST', form: { property_id: String(P.id), unit_id: String(unit.id), rule_id: String(rule.id), observed_on: day(-2), location: 'Driveway' } });
  const vid = Number(loc(res).match(/violations\/(\d+)/)[1]);
  const v = V.get(vid);
  assert.equal(v.title, 'Trash bins out of sight');
  assert.equal(v.lease_id, lease.id, 'the unit\'s current lease is the account');
  assert.equal(v.cure_by, day(5));
  assert.equal(v.status, 'open');
});

test('notices, a hearing and a fine that posts to the ledger; voiding reverses it; books balance', async () => {
  const m = client(srv.base, pm.token);
  const vid = V.open(R.accessFor(pm.user), { property_id: P.id, unit_id: unit.id, title: 'Unapproved fence color', description: 'Fence painted purple.', observed_on: day(-20), cure_by: day(-1) });
  // No fine before a notice and an upheld hearing.
  let res = await m(`/app/violations/${vid}/fine`, { method: 'POST', form: { amount: '100' } });
  assert.match(loc(res), /Send a notice first/);
  res = await m(`/app/violations/${vid}/hearing`, { method: 'POST', form: { hearing_at: `${day(10)}T18:30`, place: 'Clubhouse' } });
  assert.match(loc(res), /Send a notice before scheduling a hearing/);
  res = await m(`/app/violations/${vid}/notice`, { method: 'POST', form: { level: '2' } });
  assert.match(loc(res), /saved=1/);
  assert.equal(V.get(vid).status, 'notice_sent');
  assert.equal(V.get(vid).notice_level, 2);
  const note = store.db.prepare("SELECT * FROM notifications WHERE user_id = ? AND kind = 'violation_notice'").get(home.user.id);
  assert.match(note.title, /Notice of violation: Unapproved fence color/);
  assert.ok(store.db.prepare("SELECT 1 FROM email_outbox WHERE to_user_id = ? AND kind = 'violation_notice'").get(home.user.id), 'emailed too');
  res = await m(`/app/violations/${vid}/fine`, { method: 'POST', form: { amount: '100' } });
  assert.match(loc(res), /Hold a hearing first/);
  res = await m(`/app/violations/${vid}/hearing`, { method: 'POST', form: { hearing_at: `${day(10)}T18:30`, place: 'Clubhouse' } });
  assert.equal(V.get(vid).status, 'hearing');
  res = await m(`/app/violations/${vid}/hearing-outcome`, { method: 'POST', form: { outcome: 'upheld', body: 'Board voted 3-0.' } });
  assert.match(loc(res), /saved=1/);
  const before = accounting.leaseBalance(lease.id);
  res = await m(`/app/violations/${vid}/fine`, { method: 'POST', form: { amount: '150.00', due_date: day(30) } });
  assert.match(loc(res), /saved=1/);
  const v = V.get(vid);
  assert.equal(v.status, 'fined');
  assert.equal(v.fines_cents, 15000);
  const ev = store.db.prepare("SELECT * FROM violation_events WHERE violation_id = ? AND kind = 'fine'").get(vid);
  const charge = store.db.prepare('SELECT * FROM charges WHERE id = ?').get(ev.charge_id);
  assert.equal(charge.amount_cents, 15000);
  assert.equal(charge.lease_id, lease.id);
  assert.equal(accounting.leaseBalance(lease.id), before + 15000);
  assert.ok(balanced(), 'the books balance after the fine');
  res = await m(`/app/violations/${vid}/fines/${ev.id}/void`, { method: 'POST', form: {} });
  assert.match(loc(res), /saved=1/);
  assert.equal(accounting.leaseBalance(lease.id), before);
  assert.equal(V.get(vid).fines_cents, 0);
  assert.equal(V.get(vid).status, 'notice_sent');
  assert.ok(balanced(), 'the books balance after voiding');
  res = await m(`/app/violations/${vid}/fines/${ev.id}/void`, { method: 'POST', form: {} });
  assert.match(loc(res), /already voided/);
  // The letter prints with the attorney-review banner for staff.
  const letterEv = store.db.prepare("SELECT id FROM violation_events WHERE violation_id = ? AND kind = 'notice'").get(vid);
  const letter = await m(`/app/violations/${vid}/letters/${letterEv.id}`);
  assert.equal(letter.status, 200);
  assert.match(letter.text, /Notice of violation/);
  assert.match(letter.text, /Fence painted purple/);
  assert.match(letter.text, /needs attorney review/i);
});

test('residents see the shared timeline, respond, and cannot act; strangers see nothing', async () => {
  const vid = V.open(R.accessFor(pm.user), { property_id: P.id, unit_id: unit.id, title: 'Boat parked in driveway', observed_on: day(-3) });
  V.act(R.accessFor(pm.user), vid, 'note', { body: 'Owner is a board member, be careful.', shared: false });
  V.sendNotice(R.accessFor(pm.user), vid, { level: 1 });
  const h = client(srv.base, home.token);
  const page = await h(`/app/violations/${vid}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Courtesy notice/);
  assert.doesNotMatch(page.text, /board member/, 'team-only notes stay with the team');
  assert.doesNotMatch(page.text, /Next step/);
  const letterEv = store.db.prepare("SELECT id FROM violation_events WHERE violation_id = ? AND kind = 'notice'").get(vid);
  const letter = await h(`/app/violations/${vid}/letters/${letterEv.id}`);
  assert.equal(letter.status, 200);
  assert.doesNotMatch(letter.text, /needs attorney review/i, 'residents get the letter itself');
  assert.match((await h('/app/portal')).text, /Association notices[\s\S]*Boat parked in driveway/);
  let res = await h(`/app/violations/${vid}/act/close`, { method: 'POST', form: {} });
  assert.match(loc(res), /cannot change violations/);
  res = await h(`/app/violations/${vid}/respond`, { method: 'POST', form: { body: 'Moved the boat to storage.' } });
  assert.match(loc(res), /saved=1/);
  assert.match(store.db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind = 'violation_response' ORDER BY id DESC").get(pm.user.id).title, /Boat parked/);
  // A resident photo is shared; a stranger cannot open the case or the file.
  const fd = new FormData();
  fd.append('title', 'Empty driveway');
  fd.append('file', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], { type: 'image/png' }), 'driveway.png');
  res = await fetch(`${srv.base}/app/violations/${vid}/files`, { method: 'POST', body: fd, headers: { cookie: `${SESSION_COOKIE}=${home.token}` }, redirect: 'manual' });
  assert.match(loc(res), /saved=1/);
  const a = store.db.prepare("SELECT * FROM attachments WHERE entity_type = 'violation' AND entity_id = ?").get(vid);
  assert.equal(a.visibility, 'shared');
  const n = client(srv.base, neighbor.token);
  assert.equal((await n(`/app/violations/${vid}`)).status, 404);
  assert.equal((await n(`/app/violations/${vid}/files/${a.id}`)).status, 404);
  assert.equal((await n(`/app/violations/${vid}/respond`, { method: 'POST', form: { body: 'x' } })).status, 404);
  assert.equal((await n('/app/violations')).status, 404);
  // The team closes it as cured after re-inspection.
  res = await client(srv.base, pm.token)(`/app/violations/${vid}/act/cured`, { method: 'POST', form: {} });
  assert.equal(V.get(vid).status, 'cured');
  res = await client(srv.base, pm.token)(`/app/violations/${vid}/act/reopen`, { method: 'POST', form: { body: 'Boat is back.' } });
  assert.equal(V.get(vid).status, 'notice_sent');
});

test('roles: owners read only; leasing and maintenance staff without the section see nothing', async () => {
  const vid = V.open(adm, { property_id: P.id, unit_id: unit.id, title: 'Satellite dish on roof', observed_on: day(-1) });
  const o = client(srv.base, ownerU.token);
  const page = await o(`/app/violations/${vid}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Next step/);
  assert.match((await o('/app/violations')).text, /Satellite dish/);
  assert.match(loc(await o(`/app/violations/${vid}/act/close`, { method: 'POST', form: {} })), /cannot change violations/);
  for (const key of ['leasing_agent', 'maintenance_coordinator']) {
    const u = makeUser(key === 'leasing_agent' ? 'Lars' : 'Mo');
    staff.assign(adm, u.user.id, { role_id: roleId(key), all_properties: '1' });
    const c = client(srv.base, u.token);
    assert.equal((await c('/app/violations')).status, 404, key);
    assert.equal((await c(`/app/violations/${vid}`)).status, 404, key);
  }
  // The register lists it and the sidebar offers it to managers.
  const m = await client(srv.base, pm.token)('/app/violations?status=all');
  assert.match(m.text, /Satellite dish/);
  assert.match(m.text, /href="\/app\/violations"/);
});

test('daily reminders: once when a cure date passes, once on hearing day; the dashboard counts overdue cases', async () => {
  const vid = V.open(adm, { property_id: P.id, unit_id: unit.id, title: 'Weeds in front yard', observed_on: day(-30), cure_by: day(-2) });
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'violation_overdue' AND link = ?").get(pm.user.id, `/app/violations/${vid}`).n;
  V.remind();
  V.remind();
  assert.equal(count(), 1);
  assert.ok(V.overdueCount([P.id]) >= 1);
  const dash = await client(srv.base, pm.token)('/app');
  assert.match(dash.text, /Violations past their cure date/);
  V.sendNotice(adm, vid, { level: 2 });
  V.scheduleHearing(adm, vid, { hearing_at: `${day(0)}T19:00`, place: 'Clubhouse' });
  V.remind();
  assert.ok(store.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'violation_hearing' AND title LIKE 'Hearing today%'").get(pm.user.id));
});
