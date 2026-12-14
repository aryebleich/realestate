'use strict';
// Physical mail (Lob adapter) with a recorded stand-in for Lob: a collection
// letter and a 1099 copy are printed and posted, a double click mails once,
// failures and bad addresses are reported, tracking moves forward, a letter
// can be cancelled before printing, only staff who may send letters can mail
// them, and nothing goes out without a key.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const C = require('../lib/collections');
const T = require('../lib/tax1099');
const M = require('../lib/mail');

const { db } = store;
let srv; let admin; let adm; let acct; let tenant; let P; let caseId; let letterId;
const calls = []; let reply = null;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const day = (n) => { const d = new Date(`${accounting.today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;

test.before(async () => {
  M.adapter.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    if (reply) { const r = reply; reply = null; return new Response(JSON.stringify(r.body), { status: r.status }); }
    if (opts.method === 'DELETE') return new Response(JSON.stringify({ id: url.split('/').pop(), deleted: true }), { status: 200 });
    return new Response(JSON.stringify({ id: `ltr_${calls.length}abc`, expected_delivery_date: day(5), tracking_events: [] }), { status: 200 });
  };
  srv = await startServer();
  admin = makeUser('Mae'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Birch Court', property_type: 'multifamily', address_line1: '12 Birch Ave', city: 'Akron', state: 'OH', postal_code: '44308' });
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: '3C', status: 'occupied' });
  const lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 100000 });
  tenant = makeUser('Rae');
  const r = R.create(adm, 'residents', { first_name: 'Rae', last_name: 'Ruiz', email: 'rae-mail@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, r.id);
  R.grantRole(tenant.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 100000, due_date: day(-40), period: day(-40).slice(0, 7) });
  caseId = C.open(adm, lease.id);
  letterId = C.sendLetter(adm, caseId, { kind: 'demand' });
  acct = makeUser('Abe');
  staff.assign(adm, acct.user.id, { role_id: roleId('accountant') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acct.user.id, P.id);
});
test.after(async () => { delete process.env.LOB_API_KEY; await srv?.close(); });

test('without a key nothing is mailed and staff are told how to switch it on', async () => {
  delete process.env.LOB_API_KEY;
  const a = client(srv.base, acct.token);
  const page = (await a(`/app/collections/${caseId}`)).text;
  assert.match(page, /LOB_API_KEY/);
  assert.doesNotMatch(page, /Mail it/);
  assert.match(loc(await a(`/app/collections/${caseId}/letters/${letterId}/mail`, { method: 'POST', form: {} })), /not set up on this server/);
  assert.equal(calls.length, 0);
  assert.equal(M.piecesFor('collection_letter', letterId).length, 0);
});

test('a collection letter is printed and posted once, to the unit, from the property', async () => {
  process.env.LOB_API_KEY = 'test_abc123';
  const a = client(srv.base, acct.token);
  assert.match((await a(`/app/collections/${caseId}`)).text, /Mail it/);
  // The tenant and other people cannot mail it.
  assert.equal((await client(srv.base, tenant.token)(`/app/collections/${caseId}/letters/${letterId}/mail`, { method: 'POST', form: {} })).status, 404);
  let res = await a(`/app/collections/${caseId}/letters/${letterId}/mail`, { method: 'POST', form: { mail_type: 'certified' } });
  assert.match(loc(res), /expected to arrive/);
  assert.equal(calls.length, 1);
  const [c] = calls;
  assert.equal(c.url, 'https://api.lob.com/v1/letters');
  assert.equal(c.headers.authorization, `Basic ${Buffer.from('test_abc123:').toString('base64')}`);
  assert.match(c.headers['idempotency-key'], /^terrastone-mail-\d+$/);
  assert.deepEqual(c.body.to, { name: 'Rae Ruiz', address_line1: '12 Birch Ave', address_line2: 'Unit 3C', address_city: 'Akron', address_state: 'OH', address_zip: '44308', address_country: 'US' });
  assert.equal(c.body.from.company, 'Birch Court');
  assert.equal(c.body.use_type, 'operational');
  assert.equal(c.body.extra_service, 'certified');
  assert.match(c.body.file, /Demand for payment/);
  assert.match(c.body.file, /padding-top:3in/);
  const [piece] = M.piecesFor('collection_letter', letterId);
  assert.equal(piece.status, 'sent');
  assert.equal(piece.provider_id, 'ltr_1abc');
  assert.equal(piece.mail_type, 'certified');
  const ev = db.prepare("SELECT * FROM collection_events WHERE case_id = ? AND kind = 'letter' ORDER BY id DESC LIMIT 1").get(caseId);
  assert.match(ev.body, /mailed by post \(certified\)/);
  // A second press does not mail it again.
  res = await a(`/app/collections/${caseId}/letters/${letterId}/mail`, { method: 'POST', form: {} });
  assert.match(loc(res), /already been mailed/);
  assert.equal(calls.length, 1);
  const page = (await a(`/app/collections/${caseId}`)).text;
  assert.match(page, /post: with the printer/);
  assert.match(page, /Cancel mailing/);
});

test('tracking moves forward nightly; a letter still with the printer can be cancelled', async () => {
  const [piece] = M.piecesFor('collection_letter', letterId);
  reply = { status: 200, body: { id: piece.provider_id, tracking_events: [{ name: 'Mailed' }, { name: 'In Transit', location: 'AKRON OH' }] } };
  assert.equal(await M.daily(), '1 checked');
  assert.equal(M.getPiece(piece.id).status, 'in_transit');
  assert.equal(M.getPiece(piece.id).tracking, 'In Transit, AKRON OH');
  await assert.rejects(M.cancel(piece.id), /still with the printer/);
  reply = { status: 200, body: { id: piece.provider_id, tracking_events: [{ name: 'Delivered' }] } };
  await M.daily();
  assert.equal(M.getPiece(piece.id).status, 'delivered');
  const before = calls.length;
  assert.equal(await M.daily(), '0 checked', 'delivered pieces are not asked about again');
  assert.equal(calls.length, before);

  // A second letter: mailed, then cancelled before printing, then mailed again.
  const second = C.sendLetter(adm, caseId, { kind: 'final' });
  const a = client(srv.base, acct.token);
  await a(`/app/collections/${caseId}/letters/${second}/mail`, { method: 'POST', form: {} });
  const [p2] = M.piecesFor('collection_letter', second);
  assert.match(loc(await a(`/app/collections/${caseId}/mail/${p2.id}/cancel`, { method: 'POST', form: {} })), /Mailing cancelled/);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(M.getPiece(p2.id).status, 'cancelled');
  assert.match(loc(await a(`/app/collections/${caseId}/letters/${second}/mail`, { method: 'POST', form: {} })), /Sent to the printer/);
});

test('a refusal from the mail service and a missing ZIP code are reported, and nothing is marked mailed', async () => {
  const a = client(srv.base, acct.token);
  const third = C.sendLetter(adm, caseId, { kind: 'reminder' });
  reply = { status: 422, body: { error: { message: 'address_zip is invalid', status_code: 422 } } };
  assert.match(loc(await a(`/app/collections/${caseId}/letters/${third}/mail`, { method: 'POST', form: {} })), /refused the letter: address_zip is invalid/);
  assert.equal(M.piecesFor('collection_letter', third)[0].status, 'failed');
  assert.match((await a(`/app/collections/${caseId}`)).text, /last try failed: The mail service refused/);
  db.prepare("UPDATE properties SET postal_code = '' WHERE id = ?").run(P.id);
  const before = calls.length;
  assert.match(loc(await a(`/app/collections/${caseId}/letters/${third}/mail`, { method: 'POST', form: {} })), /Recipient: the street, city, two-letter state and ZIP code are all needed/);
  assert.equal(calls.length, before);
  db.prepare("UPDATE properties SET postal_code = '44308' WHERE id = ?").run(P.id);
  assert.match(loc(await a(`/app/collections/${caseId}/letters/${third}/mail`, { method: 'POST', form: {} })), /Sent to the printer/);
});

test('a 1099 copy is posted to the vendor and recorded as mailed', async () => {
  const payer = T.savePayer({ name: 'Birch Holdings LLC', tin_type: 'ein', tin: '12-3456789', address_line1: '1 Main St', city: 'Akron', state: 'OH', zip: '44308' });
  const v = R.create(adm, 'vendors', { company_name: 'Lee Electric', trade: 'electrical' });
  T.saveProfile(v.id, { legal_name: 'Lee Park', business_name: 'Lee Electric', tin_type: 'ssn', tin: '123-45-6780', address_line1: '4 Oak Rd', city: 'Kent', state: 'OH', zip: '44240', w9_on_file: '1' });
  const accountId = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'repairs'").get().id;
  const b = R.create(adm, 'bills', { property_id: P.id, vendor_id: v.id, account_id: accountId, bill_date: '2026-03-01', amount_cents: 300000, description: 'Wiring' });
  accounting.approveBill(b.id, adm, { viaRule: false });
  accounting.payBill(b.id, { paid_on: '2026-03-02', method: 'ach' }, adm);
  const f = T.prepare(2026, payer.id, admin.user.id);
  const ad = client(srv.base, admin.token);
  assert.match((await ad(`/app/accounting/1099/filings/${f.id}`)).text, /Mail by post/);
  const res = await ad(`/app/accounting/1099/filings/${f.id}/mail/${v.id}`, { method: 'POST', form: {} });
  assert.match(loc(res), /Recorded as mailed/);
  const c = calls.at(-1);
  assert.equal(c.body.to.name, 'Lee Park');
  assert.equal(c.body.to.company, 'Lee Electric');
  assert.equal(c.body.from.company, 'Birch Holdings LLC');
  assert.match(c.body.file, /Copy B/);
  assert.match(c.body.file, /XXX-XX-6780/);
  assert.doesNotMatch(c.body.file, /123-45-6780/, 'the recipient number is shortened');
  assert.equal(c.body.extra_service, undefined);
  const form = db.prepare('SELECT id FROM tax1099_forms WHERE filing_id = ? AND vendor_id = ?').get(f.id, v.id);
  assert.equal(T.deliveriesFor(form.id)[0].method, 'mail');
  assert.equal(M.piecesFor('tax1099', form.id).length, 1);
  // Certified is only for collection letters; staff without tax access get nothing.
  await assert.rejects(M.send('tax1099', form.id, { mail_type: 'certified' }), /first class or certified/);
  assert.equal((await client(srv.base, acct.token)(`/app/accounting/1099/filings/${f.id}/mail/${v.id}`, { method: 'POST', form: {} })).status, 404);
  const s = M.summary();
  assert.equal(s.test, true);
  assert.ok(s.sent30 >= 4);
});
