'use strict';
// Portfolio command center: residential and commercial totals, state filters,
// past due, role-aware attention items and the properties table.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const portfolio = require('../lib/portfolio');
const svg = require('../lib/dashboard-svg');

let srv;
let admin;
let adm;
const P = {};
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const today = new Date().toISOString().slice(0, 10);
const daysFrom = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

function lease(pid, unit, extra = {}) {
  const u = R.create(adm, 'units', { property_id: pid, unit_number: unit, status: 'occupied', market_rent_cents: extra.rent_cents || 150000 });
  return R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2025-01-01', end_date: daysFrom(400), rent_cents: 150000, ...extra });
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Portfolio Admin');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P.tx = R.create(adm, 'properties', { name: 'Lone Star Flats', property_type: 'multifamily', address_line1: '1 Elm', city: 'Austin', state: 'TX' });
  P.fl = R.create(adm, 'properties', { name: 'Bayside Center', property_type: 'commercial', address_line1: '2 Bay', city: 'Tampa', state: 'Florida' });
  P.ca = R.create(adm, 'properties', { name: 'Ocean Lofts', property_type: 'multifamily', address_line1: '3 Sea', city: 'San Diego', state: 'ca' });
  const a = lease(P.tx.id, '101');
  lease(P.tx.id, '102', { end_date: daysFrom(20) });
  R.create(adm, 'units', { property_id: P.tx.id, unit_number: '103', status: 'vacant', market_rent_cents: 160000 });
  const shop = lease(P.fl.id, 'A', { lease_type: 'nnn', rent_cents: 500000, rentable_sqft: 2000, pro_rata_share_pct: 20 });
  lease(P.ca.id, '1');
  // Past due: 3 months of rent on the shop, 1 month on unit 101.
  for (const m of [95, 65, 35]) accounting.createCharge({ lease_id: shop.id, kind: 'rent', amount_cents: 500000, due_date: daysFrom(-m), period: daysFrom(-m).slice(0, 7) });
  accounting.createCharge({ lease_id: a.id, kind: 'rent', amount_cents: 150000, due_date: daysFrom(-10), period: daysFrom(-10).slice(0, 7) });
  R.create(adm, 'work_orders', { property_id: P.tx.id, title: 'No heat', priority: 'emergency' });
});
test.after(() => srv.close());

test('totals split residential and commercial and add up', () => {
  const cc = portfolio.build(adm, {});
  assert.equal(cc.propertyCount, 3);
  assert.equal(cc.stateCount, 3, 'state names and lower-case codes are normalised');
  assert.equal(cc.totals.units, 5);
  assert.equal(cc.totals.vacant, 1);
  const res = cc.segments.find((s) => s.key === 'residential');
  const com = cc.segments.find((s) => s.key === 'commercial');
  assert.equal(res.units + com.units, cc.totals.units);
  assert.equal(com.units, 1);
  assert.equal(com.rent_roll_cents, 500000);
  assert.equal(com.leased_sqft, 2000);
  assert.equal(cc.totals.past_due_cents, 1650000);
  assert.equal(cc.totals.past_due_leases, 2);
  assert.equal(cc.aging.over90, 1500000, 'a balance is aged by its oldest unpaid charge');
  assert.equal(cc.delinquents[0].property_name, 'Bayside Center', 'largest balance first');
});

test('segment and state filters narrow every number', () => {
  const com = portfolio.build(adm, { seg: 'commercial' });
  assert.equal(com.totals.units, 1);
  assert.equal(com.properties.total, 1);
  assert.equal(com.totals.past_due_cents, 1500000);
  const tx = portfolio.build(adm, { state: 'TX' });
  assert.equal(tx.totals.units, 3);
  assert.equal(tx.properties.rows[0].name, 'Lone Star Flats');
  assert.equal(tx.totals.past_due_cents, 150000);
  const q = portfolio.build(adm, { q: 'ocean' });
  assert.equal(q.properties.total, 1);
  const bogus = portfolio.build(adm, { seg: 'nonsense', state: '<x>' });
  assert.equal(bogus.totals.units, 5, 'unknown filters are ignored');
});

test('attention list counts emergencies, past due, endings and vacancies', () => {
  const cc = portfolio.build(adm, {});
  const by = Object.fromEntries(cc.attention.map((a) => [a.key, a]));
  assert.equal(by.emergency.count, 1);
  assert.equal(by.past_due.count, 2);
  assert.equal(by.ending30.count, 1);
  assert.equal(by.vacant.count, 1);
  assert.ok(cc.attention.every((a) => a.count > 0), 'only items with something to do are listed');
});

test('the overview is the command center for admins and scoped for property managers', async () => {
  const page = await client(srv.base, admin.token)('/app?seg=commercial');
  assert.equal(page.status, 200);
  assert.match(page.text, /Portfolio dashboard/);
  assert.match(page.text, /<a href="\/app">Dashboard<\/a>/, "the site menu calls it the dashboard");
  assert.doesNotMatch(page.text, />Workspace</);
  assert.match(page.text, /Occupancy by state/);
  assert.match(page.text, /Bayside Center/);
  assert.doesNotMatch(page.text, /<script>/, 'no inline scripts');
  assert.doesNotMatch(page.text, / style="/, 'no inline styles (CSP)');

  const pm = makeUser('Scoped Manager');
  staff.assign(adm, pm.user.id, { role_id: roleId('property_manager') });
  store.db.prepare('INSERT INTO property_staff (property_id, user_id) VALUES (?, ?)').run(P.tx.id, pm.user.id);
  const ax = R.accessFor(store.db.prepare('SELECT * FROM users WHERE id = ?').get(pm.user.id));
  const cc = portfolio.build(ax, {});
  assert.equal(cc.propertyCount, 1, 'only assigned properties are counted');
  assert.equal(cc.totals.units, 3);
  const html = (await client(srv.base, pm.token)('/app')).text;
  assert.doesNotMatch(html, /Bayside Center/);

  const tenant = makeUser('Just Tenant');
  const t = await client(srv.base, tenant.token)('/app');
  assert.doesNotMatch(t.text, /Portfolio dashboard/, 'people who cannot report keep the simple overview');
});

test('pagination and sorting of the properties table', () => {
  const pages = portfolio.build(adm, { sort: 'name', page: '99' });
  assert.equal(pages.properties.page, pages.properties.pages, 'page is clamped');
  assert.deepEqual(portfolio.build(adm, { sort: 'name' }).properties.rows.map((r) => r.name), ['Bayside Center', 'Lone Star Flats', 'Ocean Lofts']);
  assert.equal(portfolio.build(adm, { sort: 'occupancy' }).properties.rows[0].name, 'Lone Star Flats', 'lowest occupancy first');
});

test('charts are plain SVG with titles and no inline styles', () => {
  const cc = portfolio.build(adm, {});
  const map = svg.tileMap(cc.stateRows, { selected: 'TX', hrefFor: (c) => `/app?state=${c}` });
  assert.match(map, /<svg class="tile-map"/);
  assert.match(map, /href="\/app\?state=TX"/);
  assert.match(map, /tile-on/);
  assert.doesNotMatch(map + svg.expirationBars(cc.expirations) + svg.agingBars(cc.aging), /style=/);
  assert.equal(portfolio.stateCode('Florida'), 'FL');
  assert.equal(portfolio.STATES.length, 51);
  assert.ok(today);
});
