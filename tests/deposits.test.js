'use strict';
// Condition reports and security deposit returns: the tenant signs the
// move-in report; the move-out checklist compares with move-in; the deposit
// statement itemizes deductions, applies the deposit to what is owed, records
// the refund, and can be voided. The ledger balances at every step.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const D = require('../lib/deposits');

const { db } = store;
let srv; let admin; let adm; let tenantU; let maintU; let P; let U; let lease; let moveIn; let moveOut;
const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const balanced = () => { const tb = accounting.trialBalance({ asOf: '2099-12-31' }); return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0); };
const items = (iid) => db.prepare('SELECT * FROM inspection_items WHERE inspection_id = ? ORDER BY position').all(iid);
const setItem = (iid, item, condition, notes = '') => db.prepare('UPDATE inspection_items SET condition = ?, notes = ? WHERE inspection_id = ? AND item = ? AND area = ?').run(condition, notes, iid, item[1], item[0]);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Dee'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Deposit Court', property_type: 'multifamily', address_line1: '3 Return St', city: 'Albany', state: 'NY' });
  U = R.create(adm, 'units', { property_id: P.id, unit_number: '7', status: 'occupied' });
  lease = R.create(adm, 'leases', { unit_id: U.id, status: 'active', start_date: day(-370), end_date: day(-5), rent_cents: 140000, deposit_cents: 140000 });
  tenantU = makeUser('Tess'); R.grantRole(tenantU.user.id, 'resident');
  const res = R.create(adm, 'residents', { first_name: 'Tess', last_name: 'Tenant', email: 'tess@example.com' });
  db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenantU.user.id, res.id);
  R.addLeaseResident(adm, lease.id, { resident_id: res.id, role: 'primary' });
  // Deposit charged and paid at move-in; last month's rent left unpaid.
  accounting.createCharge({ lease_id: lease.id, kind: 'deposit', amount_cents: 140000, due_date: day(-370), description: 'Security deposit' });
  R.create(adm, 'payments', { lease_id: lease.id, amount_cents: 140000, method: 'check', received_on: day(-370) });
  accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: 30000, due_date: day(-35), description: 'Partial month' });
  maintU = makeUser('Mo');
  staff.assign(adm, maintU.user.id, { role_id: roleId('maintenance_coordinator') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(maintU.user.id, P.id);
  moveIn = R.create(adm, 'inspections', { property_id: P.id, unit_id: U.id, kind: 'move_in', scheduled_on: day(-371) });
  const k = items(moveIn.id);
  for (const it of k) db.prepare("UPDATE inspection_items SET condition = 'good' WHERE id = ?").run(it.id);
  R.update(adm, 'inspections', moveIn.id, { status: 'completed' });
  moveOut = R.create(adm, 'inspections', { property_id: P.id, unit_id: U.id, kind: 'move_out', scheduled_on: day(-4) });
  for (const it of items(moveOut.id)) db.prepare("UPDATE inspection_items SET condition = 'good' WHERE id = ?").run(it.id);
  setItem(moveOut.id, ['Kitchen', 'Cabinets and counters'], 'damaged', 'Burn mark on counter');
  setItem(moveOut.id, ['Bedrooms', 'Flooring'], 'poor', 'Pet stains');
  R.update(adm, 'inspections', moveOut.id, { status: 'completed' });
});
test.after(() => srv.close());

test('the tenant reviews and signs the move-in report in the portal; staff see it', async () => {
  const t = client(srv.base, tenantU.token);
  const portal = (await t('/app/portal')).text;
  assert.match(portal, /Move-in condition report/);
  assert.match(portal, /Please review and sign/);
  const page = (await t(`/app/portal/inspections/${moveIn.id}`)).text;
  assert.match(page, /Sign the report/);
  const bad = await t(`/app/portal/inspections/${moveIn.id}/sign`, { method: 'POST', form: { signed_name: '' } });
  assert.match(decodeURIComponent(bad.headers.get('location')), /Type your full name/);
  const ok = await t(`/app/portal/inspections/${moveIn.id}/sign`, { method: 'POST', form: { signed_name: 'Tess Tenant', note: 'Small scratch on the bathroom door already there' } });
  assert.equal(ok.headers.get('location'), `/app/portal/inspections/${moveIn.id}?signed=1`);
  assert.throws(() => D.signReport(tenantU.user.id, moveIn.id, { signed_name: 'Tess Tenant' }), /already signed/);
  const row = db.prepare('SELECT tenant_signed_name, tenant_note FROM inspections WHERE id = ?').get(moveIn.id);
  assert.equal(row.tenant_signed_name, 'Tess Tenant');
  // Someone else cannot open or sign it.
  const other = makeUser('Otto'); R.grantRole(other.user.id, 'resident');
  assert.equal((await client(srv.base, other.token)(`/app/portal/inspections/${moveIn.id}`)).status, 404);
  assert.equal(D.signReport(other.user.id, moveIn.id, { signed_name: 'Otto' }), null);
  // Staff checklist shows the signature, and the move-out shows move-in beside each item.
  const c = client(srv.base, admin.token);
  assert.match((await c(`/app/inspections/${moveIn.id}/checklist`)).text, /Signed by the tenant \(<strong>Tess Tenant<\/strong>\)/);
  const mo = (await c(`/app/inspections/${moveOut.id}/checklist`)).text;
  assert.match(mo, /At move-in/);
  assert.match(mo, /worse now/);
});

test('deposit statement: deductions, deposit applied to what is owed, refund, void; ledger balances', async () => {
  const c = client(srv.base, admin.token);
  assert.equal(D.held(lease.id), 140000);
  const leasePage = (await c(`/app/leases/${lease.id}`)).text;
  const href = leasePage.match(/href="(\/app\/deposit_statements\/new\?[^"]+)"/)[1].replace(/&amp;/g, '&');
  assert.match(href, new RegExp(`inspection_id=${moveOut.id}`));
  const made = await c('/app/deposit_statements', { method: 'POST', form: { lease_id: String(lease.id), inspection_id: String(moveOut.id), move_out_on: day(-5), forwarding_address: '10 New Home Rd' } });
  assert.equal(made.status, 303);
  const sid = Number(made.headers.get('location').match(/\/(\d+)/)[1]);
  assert.throws(() => R.create(adm, 'deposit_statements', { lease_id: lease.id }), /already has a deposit statement/);
  // The two damaged items are suggested with their move-in condition.
  const st = D.get(sid);
  const sug = D.suggestions(st);
  assert.equal(sug.length, 2);
  assert.equal(sug[0].move_in.condition, 'good');
  const page = (await c(`/app/deposit_statements/${sid}`)).text;
  assert.match(page, /From the move-out inspection/);
  assert.match(page, /needs attorney review/);
  // Add one suggested item and one of our own.
  assert.equal((await c(`/app/deposit_statements/${sid}/deductions`, { method: 'POST', form: { inspection_item_id: String(sug[0].id), description: 'Kitchen counter burn', amount: '250.00' } })).status, 303);
  await c(`/app/deposit_statements/${sid}/deductions`, { method: 'POST', form: { description: 'Carpet cleaning', amount: '120' } });
  await c(`/app/deposit_statements/${sid}/deductions`, { method: 'POST', form: { description: 'Oops', amount: '5' } });
  const oops = D.deductions(sid).find((d) => d.description === 'Oops');
  await c(`/app/deposit_statements/${sid}/deductions/${oops.id}/remove`, { method: 'POST', form: {} });
  const f = D.figures(D.get(sid));
  assert.deepEqual({ held: f.held, unpaid: f.unpaid, deductions: f.deductions, applied: f.applied, refund: f.refund, owed: f.owed },
    { held: 140000, unpaid: 30000, deductions: 37000, applied: 67000, refund: 73000, owed: 0 });
  // Residents never see drafts; maintenance staff cannot change money.
  const tax = R.accessFor(tenantU.user);
  assert.equal(R.get(tax, 'deposit_statements', sid), null);
  assert.notEqual((await client(srv.base, maintU.token)(`/app/deposit_statements/${sid}/finalize`, { method: 'POST', form: {} })).status, 303);

  assert.equal((await c(`/app/deposit_statements/${sid}/finalize`, { method: 'POST', form: {} })).headers.get('location'), `/app/deposit_statements/${sid}?done=final`);
  const fin = D.get(sid);
  assert.deepEqual([fin.status, fin.held_cents, fin.applied_cents, fin.refund_cents, fin.owed_cents], ['final', 140000, 67000, 73000, 0]);
  assert.equal(accounting.leaseBalance(lease.id), 0, 'rent and deductions paid from the deposit');
  assert.equal(D.held(lease.id), 73000, 'what is left is the refund');
  assert.ok(balanced());
  assert.throws(() => D.addDeduction(sid, { description: 'Late', amount_cents: 100 }), /final/);
  // The tenant is told and can read it.
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'deposit_statement'").get(tenantU.user.id));
  const t = client(srv.base, tenantU.token);
  const mine = (await t(`/app/portal/deposit/${sid}`)).text;
  assert.match(mine, /Refund to you/);
  assert.match(mine, /\$730\.00/);
  assert.match(mine, /Carpet cleaning/);

  // Refund paid by check: the deposit liability is cleared and cash goes down.
  const cashBefore = accounting.trialBalance({ asOf: '2099-12-31' }).find((r) => r.code === '1000');
  await c(`/app/deposit_statements/${sid}/refund`, { method: 'POST', form: { paid_on: day(0), method: 'check', reference: 'Check 1042' } });
  assert.equal(D.get(sid).status, 'refunded');
  assert.equal(D.held(lease.id), 0);
  const cashAfter = accounting.trialBalance({ asOf: '2099-12-31' }).find((r) => r.code === '1000');
  assert.equal((cashAfter.credits - cashAfter.debits) - ((cashBefore?.credits || 0) - (cashBefore?.debits || 0)), 73000);
  assert.ok(balanced());
  assert.match((await t(`/app/portal/deposit/${sid}`)).text, /was paid on/);

  // Void undoes every posting.
  await c(`/app/deposit_statements/${sid}/void`, { method: 'POST', form: {} });
  assert.equal(D.get(sid).status, 'void');
  assert.equal(D.held(lease.id), 140000);
  assert.equal(accounting.leaseBalance(lease.id), 30000);
  assert.ok(balanced());
});

test('when deductions are more than the deposit, the rest stays owed', () => {
  const st = R.create(adm, 'deposit_statements', { lease_id: lease.id, inspection_id: moveOut.id });
  D.addDeduction(st.id, { description: 'Replace counter', amount_cents: 150000 });
  const fin = D.finalize(st.id, admin.user.id);
  assert.deepEqual([fin.applied_cents, fin.refund_cents, fin.owed_cents], [140000, 0, 40000]);
  assert.equal(accounting.leaseBalance(lease.id), 40000);
  assert.equal(D.held(lease.id), 0);
  assert.throws(() => D.payRefund(st.id), /no refund/);
  assert.ok(balanced());
  D.voidStatement(st.id, admin.user.id);
  assert.ok(balanced());
  // A move-out inspection of another unit cannot be used.
  const U2 = R.create(adm, 'units', { property_id: P.id, unit_number: '8' });
  const other = R.create(adm, 'inspections', { property_id: P.id, unit_id: U2.id, kind: 'move_out', scheduled_on: day(-1) });
  assert.throws(() => R.create(adm, 'deposit_statements', { lease_id: lease.id, inspection_id: other.id }), /move-out inspection/);
});

test('cost of vacancy: days empty times daily rent, on the board and the dashboard', async () => {
  const M = require('../lib/maintenance');
  const U3 = R.create(adm, 'units', { property_id: P.id, unit_number: '9', status: 'vacant', market_rent_cents: 182500 });
  R.create(adm, 'leases', { unit_id: U3.id, status: 'ended', start_date: day(-400), end_date: day(-11), rent_cents: 170000 });
  const v = M.vacancyCost(db.prepare('SELECT * FROM units WHERE id = ?').get(U3.id));
  assert.equal(v.days, 10);
  assert.equal(v.daily_cents, 6000, '$1,825 a month is $60 a day');
  assert.equal(v.lost_cents, 60000);
  assert.equal(M.vacancyCost({ ...db.prepare('SELECT * FROM units WHERE id = ?').get(U3.id), status: 'occupied' }), null);
  const sum = M.vacancySummary([P.id]);
  assert.ok(sum.units >= 1 && sum.lost_cents >= 60000);
  const c = client(srv.base, admin.token);
  assert.match((await c('/app/maintenance')).text, /\$600\.00<\/strong> rent lost/);
  assert.match((await c('/app')).text, /rent lost so far on/);
  // Maintenance staff at the property see the board figure too; residents never do.
  assert.doesNotMatch((await client(srv.base, tenantU.token)('/app')).text, /rent lost so far/);
});
