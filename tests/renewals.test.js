'use strict';
// Lease renewals: draft, send to the tenant, accept (new draft lease with the
// same people, current lease ends the day before) or decline (moving out),
// withdraw, expire; leasing staff only; tenants see offers once sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const RN = require('../lib/renewals');

const { db } = store;
let srv; let admin; let adm; let tenantU; let maintU; let P; let U;
const inDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const leaseRow = (id) => db.prepare('SELECT status, start_date, end_date, rent_cents, deposit_cents FROM leases WHERE id = ?').get(id);

function newLease(end, rent = 150000) {
  const l = R.create(adm, 'leases', { unit_id: U.id, status: 'active', start_date: inDays(-300), end_date: end, rent_cents: rent, deposit_cents: 150000 });
  return l;
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Rena'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Renewal Row', property_type: 'multifamily', address_line1: '9 Renew Ave', city: 'Ithaca', state: 'NY' });
  U = R.create(adm, 'units', { property_id: P.id, unit_number: '5', status: 'occupied' });
  tenantU = makeUser('Toni');
  R.grantRole(tenantU.user.id, 'resident');
  const res = R.create(adm, 'residents', { first_name: 'Toni', last_name: 'Tenant', email: 'toni@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenantU.user.id, res.id);
  tenantU.residentId = res.id;
  maintU = makeUser('Max');
  staff.assign(adm, maintU.user.id, { role_id: roleId('maintenance_coordinator') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maintU.user.id, P.id);
});
test.after(() => srv.close());

test('offer, send and accept: a new draft lease with the same people; the current one ends the day before', () => {
  const old = newLease(inDays(40));
  R.addLeaseResident(adm, old.id, { resident_id: tenantU.residentId, role: 'primary' });
  const sug = RN.suggest(old);
  assert.equal(sug.start_date, inDays(41));
  assert.equal(sug.rent_cents, 150000);
  const offer = R.create(adm, 'lease_renewals', { lease_id: old.id, start_date: sug.start_date, end_date: sug.end_date, rent_cents: 157500, offer_expires_on: inDays(20), message: 'We would love you to stay.' });
  assert.equal(offer.status, 'draft');
  assert.throws(() => R.create(adm, 'lease_renewals', { lease_id: old.id, start_date: sug.start_date, rent_cents: 1 }), /already has an open renewal offer/);
  // The tenant does not see drafts.
  const tax = R.accessFor(tenantU.user);
  assert.equal(R.get(tax, 'lease_renewals', offer.id), null);
  RN.send(adm, offer.id);
  assert.equal(R.get(tax, 'lease_renewals', offer.id).status, 'offered');
  const note = db.prepare("SELECT title, body FROM notifications WHERE user_id = ? AND kind = 'renewal_offer'").get(tenantU.user.id);
  assert.match(note.body, /\$1,575\.00 \(now \$1,500\.00\)/);
  assert.throws(() => R.update(adm, 'lease_renewals', offer.id, { rent_cents: 1 }), /permission/, 'a sent offer is not edited');

  const out = RN.accept(adm, offer.id, { note: 'Signed up by phone' });
  assert.equal(out.renewal.status, 'accepted');
  const fresh = leaseRow(out.lease.id);
  assert.deepEqual({ ...fresh }, { status: 'draft', start_date: inDays(41), end_date: sug.end_date, rent_cents: 157500, deposit_cents: 150000 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lease_residents WHERE lease_id = ?').get(out.lease.id).n, 1);
  assert.equal(leaseRow(old.id).end_date, inDays(40), 'already ended the day before');
  assert.throws(() => RN.accept(adm, offer.id), /already answered/);
  // No rent is charged twice for the same month: the new lease is a draft until signed.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM charges WHERE lease_id = ?").get(out.lease.id).n, 0);
  R.update(adm, 'leases', old.id, { status: 'ended' });
});

test('a month-to-month lease gets an end date; declining marks moving out', () => {
  const m2m = newLease(null);
  const o1 = R.create(adm, 'lease_renewals', { lease_id: m2m.id, start_date: inDays(30), rent_cents: 160000 });
  RN.accept(adm, o1.id);
  assert.equal(leaseRow(m2m.id).end_date, inDays(29));
  R.update(adm, 'leases', m2m.id, { status: 'ended' });

  const l = newLease(inDays(60));
  const o2 = R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(61), rent_cents: 160000 });
  RN.send(adm, o2.id);
  assert.equal(RN.decline(adm, o2.id, { note: 'Buying a house' }).status, 'declined');
  assert.equal(leaseRow(l.id).status, 'notice');
  R.update(adm, 'leases', l.id, { status: 'ended' });
});

test('checks, withdraw and expiry', () => {
  const l = newLease(inDays(90));
  assert.throws(() => R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(-400), rent_cents: 1 }), /after the current lease starts/);
  assert.throws(() => R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(91), end_date: inDays(80), rent_cents: 1 }), /on or after the start/);
  const o = R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(91), rent_cents: 1, offer_expires_on: inDays(-1) });
  assert.throws(() => RN.send(adm, o.id), /has passed/);
  R.update(adm, 'lease_renewals', o.id, { offer_expires_on: inDays(3) });
  RN.send(adm, o.id);
  assert.equal(RN.expire(inDays(3)), 0);
  assert.equal(RN.expire(inDays(4)), 1);
  assert.equal(db.prepare('SELECT status FROM lease_renewals WHERE id = ?').get(o.id).status, 'expired');
  const o2 = R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(91), rent_cents: 1 });
  assert.equal(RN.withdraw(adm, o2.id).status, 'withdrawn');
  // Only leasing staff: maintenance staff cannot see or make offers.
  const mx = R.accessFor(maintU.user);
  assert.equal(R.list(mx, 'lease_renewals', {}).total, 0);
  assert.throws(() => R.create(mx, 'lease_renewals', { lease_id: l.id, start_date: inDays(91), rent_cents: 1 }), /permission|not found/);
  R.update(adm, 'leases', l.id, { status: 'ended' });
  assert.throws(() => R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(91), rent_cents: 1 }), /active leases/);
});

test('pages: offer from the lease, send and accept with buttons', async () => {
  const l = newLease(inDays(45));
  const c = client(srv.base, admin.token);
  const page = (await c(`/app/leases/${l.id}`)).text;
  assert.match(page, /Offer a renewal/);
  const href = page.match(/href="(\/app\/lease_renewals\/new\?[^"]+)"/)[1].replace(/&amp;/g, '&');
  const form = (await c(href)).text;
  assert.match(form, new RegExp(`value="${inDays(46)}"`));
  assert.match(form, /value="1500\.00"/);
  const made = await c('/app/lease_renewals', { method: 'POST', form: { lease_id: String(l.id), start_date: inDays(46), end_date: '', rent_cents: '1550.00', offer_expires_on: inDays(15), message: '' } });
  assert.equal(made.status, 303);
  const rid = Number(made.headers.get('location').match(/\/(\d+)/)[1]);
  assert.match((await c(`/app/leases/${l.id}`)).text, /Renewal offer \(draft\)/);
  assert.equal((await c(`/app/lease_renewals/${rid}/send`, { method: 'POST', form: {} })).status, 303);
  const acc = await c(`/app/lease_renewals/${rid}/accept`, { method: 'POST', form: { note: 'yes' } });
  assert.equal(acc.headers.get('location'), `/app/lease_renewals/${rid}?done=accept`);
  const done = (await c(`/app/lease_renewals/${rid}?done=accept`)).text;
  assert.match(done, /The new lease is ready as a draft/);
  assert.match(done, /needs attorney review/);
  // Maintenance staff get no buttons that work.
  assert.notEqual((await client(srv.base, maintU.token)(`/app/lease_renewals/${rid}/withdraw`, { method: 'POST', form: {} })).status, 303);
});

test('portal: the tenant sees a sent offer, accepts it and the new lease goes out for e-signature', async () => {
  const l = newLease(inDays(50));
  R.addLeaseResident(adm, l.id, { resident_id: tenantU.residentId, role: 'primary' });
  const o = R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(51), rent_cents: 155000, offer_expires_on: inDays(10), message: 'Hope you stay' });
  const t = client(srv.base, tenantU.token);
  assert.doesNotMatch((await t('/app/portal')).text, /Accept the renewal/, 'drafts are not shown');
  RN.send(adm, o.id);
  const portal = (await t('/app/portal')).text;
  assert.match(portal, /Accept the renewal/);
  assert.match(portal, /up \$50\.00/);
  // Someone who is not on the lease cannot answer it.
  const other = makeUser('Olly'); R.grantRole(other.user.id, 'resident');
  assert.equal((await client(srv.base, other.token)(`/app/portal/renewals/${o.id}/accept`, { method: 'POST', form: { agree: '1' } })).status, 404);
  // The box must be ticked.
  const noTick = await t(`/app/portal/renewals/${o.id}/accept`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(noTick.headers.get('location')), /Tick the box/);
  assert.equal(db.prepare('SELECT status FROM lease_renewals WHERE id = ?').get(o.id).status, 'offered');
  const res = await t(`/app/portal/renewals/${o.id}/accept`, { method: 'POST', form: { agree: '1', note: 'Happy to stay' } });
  assert.equal(res.status, 303);
  const r = db.prepare('SELECT * FROM lease_renewals WHERE id = ?').get(o.id);
  assert.equal(r.status, 'accepted');
  assert.equal(r.response_note, 'Happy to stay');
  const fresh = db.prepare('SELECT * FROM leases WHERE id = ?').get(r.new_lease_id);
  assert.equal(fresh.created_by, tenantU.user.id, 'recorded as the tenant\'s action');
  const adminEmail = db.prepare('SELECT email FROM users WHERE id = ?').get(admin.user.id).email;
  if (adminEmail) {
    assert.match(res.headers.get('location'), /renewal=accepted(#|$)/);
    assert.equal(fresh.status, 'pending_signature');
    const req = db.prepare("SELECT id FROM signature_requests WHERE entity_type = 'lease' AND entity_id = ? AND status = 'pending'").get(fresh.id);
    const roles = db.prepare('SELECT role FROM signature_signers WHERE request_id = ? ORDER BY role').all(req.id).map((s) => s.role);
    assert.deepEqual(roles, ['landlord', 'resident']);
    assert.ok(db.prepare("SELECT 1 FROM email_outbox WHERE kind = 'signature_request' AND to_email = 'toni@example.com'").get(), 'the tenant is emailed a signing link');
  } else {
    assert.match(res.headers.get('location'), /renewal=accepted_draft/);
  }
  const staffNote = db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind = 'renewal_answer'").get(admin.user.id);
  assert.match(staffNote.title, /Renewal accepted/);
  assert.match((await t('/app/portal?renewal=accepted')).text, /you accepted the renewal/);
  // Answering twice is refused.
  const again = await t(`/app/portal/renewals/${o.id}/accept`, { method: 'POST', form: { agree: '1' } });
  assert.match(decodeURIComponent(again.headers.get('location')), /no longer open/);
  R.update(adm, 'leases', l.id, { status: 'ended' });
});

test('portal: declining marks moving out; an expired offer cannot be answered', async () => {
  const l = newLease(inDays(70));
  R.addLeaseResident(adm, l.id, { resident_id: tenantU.residentId, role: 'primary' });
  const o = R.create(adm, 'lease_renewals', { lease_id: l.id, start_date: inDays(71), rent_cents: 150000, offer_expires_on: inDays(5) });
  RN.send(adm, o.id);
  db.prepare('UPDATE lease_renewals SET offer_expires_on = ? WHERE id = ?').run(inDays(-1), o.id);
  assert.throws(() => RN.tenantAnswer(tenantU.user.id, o.id, 'decline'), /expired/);
  db.prepare('UPDATE lease_renewals SET offer_expires_on = ? WHERE id = ?').run(inDays(5), o.id);
  const t = client(srv.base, tenantU.token);
  const res = await t(`/app/portal/renewals/${o.id}/decline`, { method: 'POST', form: { note: 'Moving away' } });
  assert.match(res.headers.get('location'), /renewal=declined/);
  assert.equal(db.prepare('SELECT status FROM lease_renewals WHERE id = ?').get(o.id).status, 'declined');
  assert.equal(leaseRow(l.id).status, 'notice');
  assert.match(db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind = 'renewal_answer' ORDER BY id DESC").get(admin.user.id).title, /declined/);
  R.update(adm, 'leases', l.id, { status: 'ended' });
});
