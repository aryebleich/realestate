'use strict';
// The landlord's property overview: units, rent, owner math, key dates and
// documents for managers and owners; residents keep the plain public page.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser, SESSION_COOKIE } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const hub = require('../lib/property-hub');

let srv;
test.before(async () => { srv = await startServer(); });
test.after(() => srv.close());

const inDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

let adminUser;
function admin() {
  if (!adminUser) { adminUser = makeUser('Ada'); store.setUserRole(adminUser.user.id, 'admin'); adminUser.user.role = 'admin'; }
  return adminUser;
}

function setup() {
  const m = makeUser('Lara'); R.grantRole(m.user.id, 'property_manager');
  const ax = R.accessFor(m.user);
  const p = R.create(ax, 'properties', {
    name: 'Maple Court', address_line1: '10 Maple', city: 'Austin', state: 'TX',
    insurance_carrier: 'Acme Mutual', insurance_renews_on: inDays(20),
    hoa_fee_monthly_cents: 10000, water_paid_by: 'owner', electric_paid_by: 'tenant',
  });
  // The owner's own numbers: only admins (or roles with owner's financials) may enter them.
  R.update(R.accessFor(admin().user), 'properties', p.id, {
    purchase_price_cents: 50000000, estimated_value_cents: 60000000, mortgage_lender: 'First Example Bank',
    mortgage_balance_cents: 40000000, mortgage_payment_cents: 250000, property_tax_annual_cents: 1200000, insurance_premium_annual_cents: 240000,
  });
  const u1 = R.create(ax, 'units', { property_id: p.id, unit_number: '1', status: 'occupied', bedrooms: 2, bathrooms: 1, market_rent_cents: 210000 });
  const u2 = R.create(ax, 'units', { property_id: p.id, unit_number: '2', status: 'vacant', market_rent_cents: 190000 });
  const lease = R.create(ax, 'leases', { unit_id: u1.id, status: 'active', start_date: '2026-01-01', end_date: inDays(45), rent_cents: 200000 });
  const res = R.create(ax, 'residents', { first_name: 'Rita', last_name: 'Renter' });
  R.addLeaseResident(ax, lease.id, { resident_id: res.id, role: 'primary' });
  R.create(ax, 'work_orders', { property_id: p.id, unit_id: u1.id, title: 'Dishwasher leaking', priority: 'high' });
  return { m, ax, p, u1, u2, lease, res };
}

test('the property hub adds up units, rent, cash flow and equity', () => {
  const { p } = setup();
  const h = hub.forProperty(store.db.prepare('SELECT * FROM properties WHERE id = ?').get(p.id));
  assert.equal(h.counts.units, 2);
  assert.equal(h.counts.occupied, 1);
  assert.equal(h.counts.occupancy_pct, 50);
  assert.equal(h.rent.scheduled_cents, 200000);
  assert.equal(h.units[0].resident, 'Rita Renter');
  // 2,000 rent − 2,500 mortgage − 1,000 tax − 200 insurance − 100 HOA
  assert.equal(h.owner.fixed_monthly_cents, 250000 + 100000 + 20000 + 10000);
  assert.equal(h.owner.cash_flow_monthly_cents, 200000 - 380000);
  assert.equal(h.owner.equity_cents, 20000000);
  const kinds = h.dates.map((d) => d.kind);
  assert.ok(kinds.includes('Insurance renews'));
  assert.ok(kinds.includes('Lease ends'));
  assert.equal(h.work[0].title, 'Dishwasher leaking');
});

test('managers get the overview page; the details tab keeps the full record', async () => {
  const { m, p } = setup();
  const go = client(srv.base, m.token);
  const page = await go(`/app/properties/${p.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Monthly rent roll/);
  assert.match(page.text, /Unit 1/);
  assert.match(page.text, /Rita Renter/);
  assert.doesNotMatch(page.text, /Cash flow before repairs/, "a property manager does not see the owner's financials");
  assert.doesNotMatch(page.text, /First Example Bank/);
  assert.match(page.text, /Insurance renews/);
  assert.match(page.text, /Dishwasher leaking/);
  assert.match(page.text, /tab=documents">1 file|tab=documents">0 files/, 'the overview links to the documents tab');
  assert.match((await go(`/app/properties/${p.id}?tab=documents`)).text, /id="documents"/, 'documents have their own tab');
  const details = await go(`/app/properties/${p.id}?tab=details`);
  assert.match(details.text, /Save changes/);
  assert.match(details.text, /Property overview/);
  assert.doesNotMatch(details.text, /name="mortgage_balance_cents"/, 'and cannot edit them');
  const ownerView = await client(srv.base, admin().token)(`/app/properties/${p.id}`);
  assert.match(ownerView.text, /Cash flow before repairs/);
  assert.match(ownerView.text, /First Example Bank/);
  const list = await go('/app/properties');
  assert.match(list.text, /class="prop-card panel"/);
  assert.match(list.text, /1\/2<small>units leased/);
});

test('a resident sees only public facts, never the mortgage or the hub', async () => {
  const { p, res } = setup();
  const r = makeUser('Rita'); R.grantRole(r.user.id, 'resident');
  store.db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(r.user.id, res.id);
  const page = await client(srv.base, r.token)(`/app/properties/${p.id}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Monthly rent roll/);
  assert.doesNotMatch(page.text, /First Example Bank/);
  assert.doesNotMatch(page.text, /Acme Mutual/);
  assert.doesNotMatch(page.text, /400,000/);
  const list = await client(srv.base, r.token)('/app/properties');
  assert.doesNotMatch(list.text, /prop-card/);
});

test('owners see the overview and its documents; strangers cannot open them', async () => {
  const { m, ax, p } = setup();
  const o = makeUser('Omar'); R.grantRole(o.user.id, 'owner');
  const owner = R.create(R.accessFor(admin().user), 'owners', { name: 'Omar Holdings' });
  store.db.prepare('UPDATE owners SET user_id = ? WHERE id = ?').run(o.user.id, owner.id);
  R.setPropertyOwner(R.accessFor(admin().user), p.id, { owner_id: owner.id, ownership_pct: 100 });

  // Manager uploads a document.
  const fd = new FormData();
  fd.append('title', 'Insurance policy 2027');
  fd.append('file', new Blob(['policy text'], { type: 'text/plain' }), 'policy.txt');
  const up = await fetch(`${srv.base}/app/properties/${p.id}/documents`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: `${SESSION_COOKIE}=${m.token}` } });
  const doc = store.db.prepare("SELECT * FROM attachments WHERE entity_type = 'property' AND entity_id = ?").get(p.id);
  assert.equal(up.status, 303);
  assert.ok(doc, 'the document is stored');

  const og = client(srv.base, o.token);
  const page = await og(`/app/properties/${p.id}`);
  assert.match(page.text, /Monthly rent roll/);
  assert.match(page.text, /Cash flow before repairs/, 'owners see their own numbers');
  assert.equal(up.headers.get('location'), `/app/properties/${p.id}?tab=documents`);
  const docs = await og(`/app/properties/${p.id}?tab=documents`);
  assert.match(docs.text, /Insurance policy 2027/);
  assert.doesNotMatch(docs.text, /documents\/\d+\/delete/, 'owners cannot delete documents');
  const file = await og(`/app/attachments/${doc.id}`);
  assert.equal(file.status, 200);
  assert.equal(file.text, 'policy text');

  const stranger = makeUser('Sam');
  const denied = await client(srv.base, stranger.token)(`/app/attachments/${doc.id}`);
  assert.equal(denied.status, 404);
});

test('unit cards offer the next step, and the rent roll downloads as CSV', async () => {
  const { m, p, u2, lease } = setup();
  const go = client(srv.base, m.token);
  const page = await go(`/app/properties/${p.id}`);
  assert.ok(page.text.includes(`/app/payments/new?lease_id=${lease.id}`), 'leased unit: record a payment');
  assert.ok(page.text.includes(`/app/leases/new?unit_id=${u2.id}&amp;rent_cents=1900.00`), 'vacant unit: start a lease at market rent');
  const csv = await go(`/app/properties/${p.id}/rent-roll.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /rent-roll-maple-court-/);
  const lines = csv.text.trim().split(/\r\n/);
  assert.equal(lines[0], 'Unit,Status,Beds,Baths,Sq ft,Resident,Lease start,Lease end,Rent,Market rent,Deposit,Past due');
  assert.match(lines[1], /^1,occupied,2,1,,Rita Renter,2026-01-01,\d{4}-\d{2}-\d{2},2000\.00,2100\.00,0\.00,0\.00$/);
  assert.match(lines[3], /^Total,1 of 2 leased,.*,2000\.00,4000\.00,/);

  const stranger = makeUser('Stan');
  assert.equal((await client(srv.base, stranger.token)(`/app/properties/${p.id}/rent-roll.csv`)).status, 404);
});
