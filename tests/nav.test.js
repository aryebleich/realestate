'use strict';
// Workspace navigation: 11 sections that keep every existing link, global
// search inside each person's scope, favorites, quick create and role views.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const nav = require('../lib/nav');
const { hubsFor } = require('../routes/ops');

let srv;
let admin;
let adm;
const P = {};
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const hrefs = (html) => [...html.matchAll(/class="app-side-link[^"]*" href="([^"]+)"/g)].map((m) => m[1]);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Nav Admin');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P.a = R.create(adm, 'properties', { name: 'Maple Court', property_type: 'multifamily', address_line1: '10 Maple', city: 'Denver', state: 'CO' });
  P.b = R.create(adm, 'properties', { name: 'Birch Plaza', property_type: 'commercial', address_line1: '20 Birch', city: 'Boise', state: 'ID' });
  const u = R.create(adm, 'units', { property_id: P.a.id, unit_number: '7B', status: 'occupied' });
  const l = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2025-01-01', end_date: '2026-12-31', rent_cents: 120000 });
  const r = R.create(adm, 'residents', { first_name: 'Zelda', last_name: 'Quill', email: 'zq@example.com' });
  R.addLeaseResident(adm, l.id, { resident_id: r.id });
  P.lease = l;
  R.create(adm, 'vendors', { company_name: 'Quillfix Plumbing', trade: 'plumbing' });
});
test.after(() => srv.close());

test('the sidebar has the 11 sections and keeps every link the person had', async () => {
  const page = await client(srv.base, admin.token)('/app');
  assert.equal(page.status, 200);
  for (const label of ['Properties', 'Finding tenants', 'Tenants', 'Repairs &amp; upkeep', 'Money', 'Rules &amp; insurance', 'Advertising', 'Reports', 'Messages', 'Settings']) {
    assert.match(page.text, new RegExp(`</span>${label}</summary>`), `${label} section`);
  }
  assert.equal(nav.SECTIONS.length, 11);
  const links = new Set(hrefs(page.text));
  for (const [h] of hubsFor(adm)) assert.ok(links.has(h), `hub ${h} is still linked`);
  for (const n of ['properties', 'units', 'leases', 'residents', 'work_orders', 'vendors', 'payments', 'bills', 'gl_accounts', 'workflow_rules', 'jurisdiction_rules']) {
    assert.ok(links.has(`/app/${n}`), `${n} list is still linked`);
  }
  assert.match(page.text, /href="\/app\/menu"/, 'phones get the full menu');
  assert.match(page.text, /action="\/app\/search"/);
});

test('every hub and record list lands in exactly one section', () => {
  const resources = [['properties', 'Properties'], ['leases', 'Leases'], ['mystery_records', 'Mystery']];
  const out = nav.build({ hubs: [['/app/leasing', 'Leasing'], ['/app/new-thing', 'New thing']], resources });
  const all = out.flatMap((s) => s.items.map((i) => i.href));
  assert.equal(new Set(all).size, all.length, 'no duplicates');
  assert.ok(all.includes('/app/new-thing') && all.includes('/app/mystery_records'), 'unknown pages are not dropped');
  const active = nav.settleActive(nav.build({ hubs: [['/app/accounting', 'A'], ['/app/accounting/statements', 'S']] }), '/app/accounting/statements');
  assert.deepEqual(active.flatMap((s) => s.items.filter((i) => i.active).map((i) => i.href)), ['/app/accounting/statements']);
});

test('sections follow staff roles', async () => {
  const agent = makeUser('Lena');
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  const page = await client(srv.base, agent.token)('/app');
  const links = hrefs(page.text);
  assert.ok(links.includes('/app/leasing'));
  assert.ok(!links.includes('/app/accounting'), 'no accounting for a leasing agent');
  assert.ok(!links.includes('/app/settings/team'));
  assert.doesNotMatch(page.text, /href="\/app\/bills\/new"/, 'quick create follows the role');
  assert.match(page.text, /href="\/app\/leases\/new"/);
  const mine = await client(srv.base, admin.token)('/app');
  assert.match(mine.text, /href="\/app\/properties\/new"/);
});

test('global search finds records inside the person\'s scope only', async () => {
  const go = client(srv.base, admin.token);
  const res = await go('/app/search?q=quill');
  assert.equal(res.status, 200);
  assert.match(res.text, /Zelda/);
  assert.match(res.text, /Quillfix Plumbing/);
  assert.match(res.text, new RegExp(`href="/app/leases/${P.lease.id}"`), 'leases are found by tenant name');
  assert.match((await go('/app/search?q=birch')).text, /Birch Plaza/);
  assert.match((await go('/app/search?q=b')).text, /at least 2 letters/);

  const pm = makeUser('Pat');
  staff.assign(adm, pm.user.id, { role_id: roleId('property_manager') });
  store.db.prepare('INSERT INTO property_staff (property_id, user_id) VALUES (?, ?)').run(P.a.id, pm.user.id);
  const scoped = await client(srv.base, pm.token)('/app/search?q=a');
  const r2 = await client(srv.base, pm.token)('/app/search?q=plaza');
  assert.doesNotMatch(r2.text, /Birch Plaza/, 'a manager does not find properties they are not assigned to');
  assert.equal(scoped.status, 200);
  const outsider = makeUser('Olly');
  assert.doesNotMatch((await client(srv.base, outsider.token)('/app/search?q=quill')).text, /Zelda/);
});

test('favorites pin pages and filtered lists, and only safe workspace links', async () => {
  const go = client(srv.base, admin.token);
  const add = await go('/app/favorites', { method: 'POST', form: { href: '/app/leases?status=active', label: 'Active leases' } });
  assert.equal(add.status, 303);
  assert.equal(add.headers.get('location'), '/app/leases?status=active');
  const page = await go('/app/leases?status=active');
  assert.match(page.text, /Favorites/);
  assert.match(page.text, /aria-pressed="true"/, 'the star shows the page is pinned');
  assert.equal((await go('/app/favorites', { method: 'POST', form: { href: 'https://evil.example/', label: 'x' } })).status, 400);
  assert.equal((await go('/app/favorites', { method: 'POST', form: { href: '/app/../admin', label: 'x' } })).status, 400);
  const fav = nav.favorites(admin.user.id)[0];
  await go(`/app/favorites/${fav.id}/rename`, { method: 'POST', form: { label: 'Leases now' } });
  assert.equal(nav.favorites(admin.user.id)[0].label, 'Leases now');
  const other = makeUser('Ivy');
  await client(srv.base, other.token)(`/app/favorites/${fav.id}/remove`, { method: 'POST', form: {} });
  assert.equal(nav.favorites(admin.user.id).length, 1, 'nobody else can remove my favorites');
  await go('/app/favorites', { method: 'POST', form: { href: '/app/leases?status=active', label: 'x' } });
  assert.equal(nav.favorites(admin.user.id).length, 0, 'pressing the star again unpins');
  for (let i = 0; i < nav.MAX_FAVORITES; i++) nav.toggleFavorite(admin.user.id, `/app/properties?page=${i + 1}`, `P${i}`);
  assert.throws(() => nav.toggleFavorite(admin.user.id, '/app/units', 'Units'), /up to 20/);
  assert.equal((await go('/app/menu')).status, 200);
});

test('people with several roles switch views; the view only changes the menu', async () => {
  const both = makeUser('Morgan');
  staff.assign(adm, both.user.id, { role_id: roleId('property_manager'), all_properties: '1' });
  R.grantRole(both.user.id, 'resident');
  const go = client(srv.base, both.token);
  assert.match((await go('/app')).text, /name="view"/, 'the switcher shows for two roles');
  assert.doesNotMatch((await client(srv.base, admin.token)('/app')).text, /name="view"/, 'one role: no switcher');
  const sw = await go('/app/view', { method: 'POST', form: { view: 'resident' } });
  assert.equal(sw.headers.get('location'), '/app/portal');
  assert.equal((await go('/app')).headers.get('location'), '/app/portal');
  const portal = await go('/app/portal');
  assert.ok(!hrefs(portal.text).includes('/app/settings/team') && !hrefs(portal.text).includes('/app/leasing'), 'tenant view hides management sections');
  assert.equal((await go('/app/leasing')).status, 200, 'pages stay open: views are not permissions');
  await go('/app/view', { method: 'POST', form: { view: 'owner' } });
  assert.equal(nav.currentView(R.accessFor(both.user)), 'resident', 'a role you do not hold is ignored');
  await go('/app/view', { method: 'POST', form: { view: 'all' } });
  assert.equal(nav.currentView(R.accessFor(both.user)), null);
  assert.equal((await go('/app')).status, 200);
});

test('every menu page has a plain-language name and a one-line explanation', async () => {
  const sections = nav.build({ hubs: hubsFor(adm), resources: [], mls: { staff: true, market: true } });
  for (const s of sections) {
    assert.ok(s.hint, `${s.label} section explains itself`);
    for (const it of s.items) assert.ok(nav.plainHint(it.href), `${it.href} has an explanation`);
  }
  for (const def of nav.SECTIONS.flatMap(([, , , entries]) => entries)) {
    const href = def.startsWith('/app') ? def : `/app/${def}`;
    assert.ok(nav.PLAIN[href], `${href} has a plain name`);
  }
  const page = (await client(srv.base, admin.token)('/app/menu')).text;
  assert.match(page, /Late rent|Money overview/);
  assert.match(page, /Repair requests/);
  assert.match(page, /menu-link-hint/);
  for (const jargon of ['>KPI dashboard<', '>Bills (payables)<', '>Prospects (guest cards)<', '>Make-ready tasks<', '>Workflow rules<', '>Accounting home<']) {
    assert.ok(!page.includes(jargon), `${jargon} is renamed`);
  }
});
