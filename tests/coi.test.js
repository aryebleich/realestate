'use strict';
// Certificates of insurance for commercial tenants and vendors: requirements,
// compliance status, uploads with files, review, roles and expiry reminders.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser, SESSION_COOKIE } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const coi = require('../lib/coi');

let srv;
let admin;
let adm;
let P;
let lease;
let vendor;
let tenant;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const full = { insurer: 'Acme Mutual', gl_occurrence_cents: '1M', gl_aggregate_cents: '2,000,000', additional_insured: '1', waiver_of_subrogation: '1' };
const PDF = Buffer.from('%PDF-1.4\n% test certificate\n');

async function upload(token, path, fields, file = PDF) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('file', new Blob([file], { type: 'application/pdf' }), 'coi.pdf');
  return fetch(srv.base + path, { method: 'POST', body: fd, headers: { cookie: `${SESSION_COOKIE}=${token}` }, redirect: 'manual' });
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Coi Admin');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Harbor Retail', property_type: 'commercial', address_line1: '1 Dock', city: 'Tampa', state: 'FL' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '104', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', lease_type: 'nnn', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 500000 });
  tenant = makeUser('Tess');
  const r = R.create(adm, 'residents', { first_name: 'Coastal', last_name: 'Coffee', email: 'coffee@example.com' });
  store.db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, r.id);
  R.grantRole(tenant.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  vendor = R.create(adm, 'vendors', { company_name: 'Bolt Electric', trade: 'electrical', email: 'bolt@example.com' });
});
test.after(() => srv.close());

test('amounts, defaults and shortfalls are read in plain dollars', () => {
  assert.equal(coi.dollars('1M', 'x'), 100000000);
  assert.equal(coi.dollars('$2,000,000', 'x'), 200000000);
  assert.equal(coi.dollars('500k', 'x'), 50000000);
  assert.equal(coi.dollars('', 'x'), null);
  assert.throws(() => coi.dollars('lots', 'GL'), /GL: enter an amount/);
  const req = coi.requirement('vendor', vendor.id);
  assert.equal(req.custom, false);
  assert.equal(req.gl_occurrence_cents, 100000000);
  assert.equal(req.workers_comp, 1);
  const gaps = coi.issues({ gl_occurrence_cents: 50000000, gl_aggregate_cents: 200000000, auto_cents: 100000000, workers_comp: 1, additional_insured: 0 }, req);
  assert.deepEqual(gaps, ['General liability, each occurrence is $500,000; needs $1,000,000', 'Owner named as additional insured is not shown']);
});

test('a tenant moves from missing to compliant, expiring and expired', () => {
  const h = coi.holder('lease', lease.id);
  assert.equal(h.name, 'Coastal Coffee');
  assert.equal(coi.status(h).key, 'missing');
  assert.throws(() => coi.addCertificate({ type: 'lease', id: lease.id, body: { insurer: 'X' }, userId: admin.user.id }), /expires/);
  assert.throws(() => coi.addCertificate({ type: 'lease', id: lease.id, body: { insurer: 'X', expires_on: day(10), effective_on: day(20) }, userId: admin.user.id }), /before the expiry/);
  const low = coi.addCertificate({ type: 'lease', id: lease.id, body: { ...full, gl_occurrence_cents: '500000', expires_on: day(200) }, userId: admin.user.id, accept: true });
  assert.equal(coi.status(h).key, 'deficient');
  assert.match(coi.status(h).issues[0], /needs \$1,000,000/);
  coi.addCertificate({ type: 'lease', id: lease.id, body: { ...full, expires_on: day(300) }, userId: admin.user.id, accept: true });
  assert.equal(coi.status(h).key, 'compliant', 'the latest accepted certificate counts');
  assert.equal(coi.status(h, { on: day(280) }).key, 'expiring');
  assert.equal(coi.status(h, { on: day(301) }).key, 'expired');
  assert.ok(low);
  coi.saveRequirement('lease', lease.id, { gl_occurrence_cents: '5M', additional_insured: '1' }, admin.user.id);
  assert.equal(coi.status(h).key, 'deficient', 'a higher lease-specific requirement applies');
  assert.equal(coi.requirement('lease', lease.id).custom, true);
  coi.resetRequirement('lease', lease.id);
  assert.equal(coi.status(h).key, 'compliant');
});

test('vendor certificates keep the vendor expiry date in step', () => {
  const h = () => coi.holder('vendor', vendor.id);
  assert.equal(coi.status(h()).key, 'missing');
  R.update(adm, 'vendors', vendor.id, { coi_expires_on: day(90) });
  assert.equal(coi.status(h()).key, 'date_only', 'an old date without a certificate still shows');
  const cid = coi.addCertificate({ type: 'vendor', id: vendor.id, body: { ...full, auto_cents: '1M', workers_comp: '1', expires_on: day(400) }, userId: admin.user.id });
  assert.equal(coi.getCertificate(cid).status, 'pending');
  assert.equal(h().vendor.coi_expires_on, day(90), 'pending certificates do not change the date');
  coi.review(cid, 'accepted', '', admin.user.id);
  assert.equal(h().vendor.coi_expires_on, day(400));
  assert.equal(coi.status(h()).key, 'compliant');
  assert.throws(() => coi.review(cid, 'rejected', '', admin.user.id), /Say why/);
});

test('tenants send certificates with a file; staff review them and the file stays private', async () => {
  const res = await upload(tenant.token, `/app/leases/${lease.id}/insurance`, { ...full, expires_on: day(500), accept: '1' });
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /saved=1/);
  const mine = coi.certificates('lease', lease.id)[0];
  assert.equal(mine.status, 'pending', 'a tenant cannot accept their own certificate');
  assert.ok(mine.attachment_id);
  const note = store.db.prepare("SELECT * FROM notifications WHERE user_id = ? AND kind = 'coi_received'").get(admin.user.id);
  assert.ok(note, 'staff are told a certificate arrived');

  const noFile = await upload(tenant.token, `/app/leases/${lease.id}/insurance`, { ...full, expires_on: day(500) }, null);
  assert.match(noFile.headers.get('location'), /error=Attach/);

  const page = await client(srv.base, tenant.token)(`/app/leases/${lease.id}/insurance`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Send a certificate/);
  assert.doesNotMatch(page.text, /Change for this lease/, 'tenants cannot change requirements');
  const file = await client(srv.base, tenant.token)(`/app/insurance/certificates/${mine.id}/file`);
  assert.equal(file.status, 200);
  assert.match(file.text, /%PDF/);

  const stranger = makeUser('Stranger');
  assert.equal((await client(srv.base, stranger.token)(`/app/leases/${lease.id}/insurance`)).status, 404);
  assert.equal((await client(srv.base, stranger.token)(`/app/insurance/certificates/${mine.id}/file`)).status, 404);
  assert.equal((await upload(stranger.token, `/app/leases/${lease.id}/insurance`, { ...full, expires_on: day(500) })).status, 404);

  const go = client(srv.base, admin.token);
  const rej = await go(`/app/insurance/certificates/${mine.id}/reject`, { method: 'POST', form: { note: 'Additional insured must name the owner LLC' } });
  assert.equal(rej.status, 303);
  assert.equal(coi.getCertificate(mine.id).status, 'rejected');
  assert.ok(store.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'coi_rejected'").get(tenant.user.id), 'the tenant hears why');
  assert.equal((await client(srv.base, tenant.token)(`/app/insurance/certificates/${mine.id}/accept`, { method: 'POST', form: {} })).status, 404);
});

test('roles: leasing staff handle tenants, maintenance staff handle vendors', async () => {
  const agent = makeUser('Lea Agent');
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  const mc = makeUser('Max Maint');
  staff.assign(adm, mc.user.id, { role_id: roleId('maintenance_coordinator'), all_properties: '1' });
  const a = client(srv.base, agent.token);
  const m = client(srv.base, mc.token);
  assert.equal((await a(`/app/leases/${lease.id}/insurance`)).status, 200);
  assert.equal((await a(`/app/vendors/${vendor.id}/insurance`)).status, 404);
  assert.equal((await m(`/app/vendors/${vendor.id}/insurance`)).status, 200);
  assert.equal((await m(`/app/leases/${lease.id}/insurance`)).status, 404);
  const reg = await a('/app/insurance');
  assert.equal(reg.status, 200);
  assert.match(reg.text, /Coastal Coffee/);
  assert.doesNotMatch(reg.text, /Bolt Electric/);
  assert.match((await m('/app/insurance')).text, /Bolt Electric/);
  assert.equal((await a('/app/insurance/defaults/lease', { method: 'POST', form: { gl_occurrence_cents: '1' } })).status, 404, 'only admins change defaults');
  assert.equal((await client(srv.base, admin.token)('/app/insurance?state=problem')).status, 200);
});

test('expiry reminders go to staff and the holder once per step', () => {
  const tenantNotes = () => store.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'coi_request'").get(tenant.user.id).n;
  const staffNotes = () => store.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'coi_expiring'").get(admin.user.id).n;
  const exp = coi.status(coi.holder('lease', lease.id)).expires_on;
  const before = (n) => { const d = new Date(`${exp}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  coi.remind({ on: before(60) });
  assert.equal(tenantNotes(), 0, 'nothing two months ahead');
  coi.remind({ on: before(25) });
  coi.remind({ on: before(24) });
  assert.equal(tenantNotes(), 1, 'one 30-day reminder');
  coi.remind({ on: before(5) });
  assert.equal(tenantNotes(), 2, 'then a 7-day reminder');
  coi.remind({ on: before(-3) });
  assert.equal(tenantNotes(), 3, 'then an expired notice');
  assert.ok(staffNotes() >= 3);
  const mail = store.db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE to_user_id = ? AND kind = 'coi_request'").get(tenant.user.id);
  assert.ok(mail.n >= 1, 'the tenant is emailed');
});

test('the command center counts insurance problems', () => {
  const other = R.create(adm, 'units', { property_id: P.id, unit_number: '105', status: 'occupied' });
  R.create(adm, 'leases', { unit_id: other.id, status: 'active', lease_type: 'gross', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 300000 });
  const cc = require('../lib/portfolio').build(adm, {});
  const item = cc.attention.find((x) => x.key === 'coi_tenants');
  assert.ok(item && item.count >= 1, 'a commercial lease with no certificate is flagged');
});
