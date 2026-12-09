'use strict';
// Percentage rent: natural and fixed (tiered) breakpoints, cumulative billing from
// monthly sales reports, corrections credited, late-report reminders. Ledger must balance.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const C = require('../lib/commercial');
const PR = require('../lib/percentage-rent');

let srv;
let adm;
let P;
let n = 0;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};
const lease = (extra = {}) => {
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: `R${++n}`, status: 'occupied' });
  return R.get(adm, 'leases', R.create(adm, 'leases', { unit_id: u.id, status: 'active', lease_type: 'percentage', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 1000000, ...extra }).id);
};
const pctCharges = (id) => store.db.prepare("SELECT * FROM charges WHERE lease_id = ? AND category = 'percentage_rent' AND status != 'void' ORDER BY id").all(id);

test.before(async () => {
  srv = await startServer();
  const a = makeUser('Pia'); store.setUserRole(a.user.id, 'admin'); a.user.role = 'admin';
  adm = R.accessFor(a.user);
  P = R.create(adm, 'properties', { name: 'Sunset Mall', property_type: 'commercial', address_line1: '1 Mall Rd', city: 'Phoenix', state: 'AZ' });
});
test.after(() => srv.close());

test('natural breakpoint follows the rent schedule; overage bills year to date, once per change', () => {
  const l = lease(); // $10,000 a month = $120,000 a year
  PR.saveTerms(l.id, { rate_pct: '6', breakpoint_type: 'natural' });
  assert.equal(PR.tiers(l, PR.getTerms(l.id), 2025)[0].from_cents, 200000000, '$120,000 ÷ 6% = $2,000,000');
  C.addStep(l.id, { effective_date: '2026-07-01', method: 'fixed', value: '12000' });
  assert.equal(PR.annualBaseRent(l, 2026), 6 * 1000000 + 6 * 1200000, 'the 2026 breakpoint uses the stepped rent');

  for (let m = 1; m <= 10; m++) PR.saveReport(l, { period: `2025-${String(m).padStart(2, '0')}`, gross_sales: '200,000' });
  assert.equal(pctCharges(l.id).length, 0, '$2,000,000 by October: not over the breakpoint yet');
  PR.saveReport(l, { period: '2025-11', gross_sales: '250000', exclusions: '10000' });
  let s = PR.yearSummary(l, 2025);
  assert.equal(s.sales_cents, 224000000);
  assert.equal(s.overage_cents, 1440000, '6% of the $240,000 above the breakpoint');
  assert.equal(pctCharges(l.id).length, 1);
  PR.saveReport(l, { period: '2025-12', gross_sales: '300000' });
  s = PR.yearSummary(l, 2025);
  assert.equal(s.overage_cents, Math.round((254000000 - 200000000) * 0.06));
  assert.equal(s.billed_cents, s.overage_cents, 'billed matches what is due');
  assert.equal(pctCharges(l.id)[1].amount_cents, 1800000, 'December bills only the extra $300,000 × 6%');
  assert.ok(pctCharges(l.id).every((c) => store.db.prepare('SELECT system_key FROM gl_accounts WHERE id = ?').get(c.account_id).system_key === 'percentage_rent'));

  // A correction downward is credited back.
  PR.saveReport(l, { period: '2025-12', gross_sales: '100000' });
  s = PR.yearSummary(l, 2025);
  assert.equal(s.overage_cents, Math.round((234000000 - 200000000) * 0.06));
  assert.equal(s.billed_cents, s.overage_cents);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM lease_credits WHERE lease_id = ? AND source_type = 'percentage_rent'").get(l.id).n, 1);
  assert.ok(balanced(), 'the books balance');
});

test('fixed breakpoints with a second tier; bad terms are refused', () => {
  const l = lease();
  assert.throws(() => PR.saveTerms(l.id, { rate_pct: '5', breakpoint_type: 'fixed' }), /breakpoint/);
  assert.throws(() => PR.saveTerms(l.id, { rate_pct: '5', breakpoint_type: 'fixed', breakpoint: '1000000', rate2_pct: '3', breakpoint2: '500000' }), /higher than the first/);
  assert.throws(() => PR.saveReport(l, { period: '2025-01', gross_sales: '10' }), /terms first/);
  PR.saveTerms(l.id, { rate_pct: '5', breakpoint_type: 'fixed', breakpoint: '1,000,000', rate2_pct: '3', breakpoint2: '2,000,000' });
  const t = PR.tiers(l, PR.getTerms(l.id), 2025);
  assert.equal(PR.overage(250000000, t), 5000000 + 1500000, '5% of $1M + 3% of $500k');
  assert.equal(PR.overage(90000000, t), 0);
  assert.throws(() => PR.saveReport(l, { period: '2025-13', gross_sales: '1' }), /month/);
  assert.throws(() => PR.saveReport(l, { period: '2025-02', gross_sales: '100', exclusions: '200' }), /exclusions/);
});

test('late sales reports remind the property staff once', () => {
  const l = lease({ start_date: '2026-01-01' });
  PR.saveTerms(l.id, { rate_pct: '7', report_due_day: '15' });
  const mgr = makeUser('Moe');
  staff.assign(adm, mgr.user.id, { role_id: roleId('property_manager'), all_properties: '1' });
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'sales_report_late' AND link LIKE ?").get(mgr.user.id, `/app/leases/${l.id}/%`).n;
  PR.remindLateReports({ on: '2026-03-10' });
  assert.equal(count(), 0, 'not due until the 15th');
  PR.remindLateReports({ on: '2026-03-16' });
  PR.remindLateReports({ on: '2026-03-17' });
  assert.equal(count(), 1, 'February is late: one reminder');
  PR.saveReport(l, { period: '2026-03', gross_sales: '1000' });
  PR.saveReport(l, { period: '2026-02', gross_sales: '1000' });
  PR.remindLateReports({ on: '2026-04-20' });
  assert.equal(count(), 1, 'March was reported: no new reminder');
});

test('on the terms page, leasing sets terms and accounting records sales', async () => {
  const l = lease();
  const agent = makeUser('Lou'); staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  const acc = makeUser('Ann'); staff.assign(adm, acc.user.id, { role_id: roleId('accountant'), all_properties: '1' });
  const asAgent = client(srv.base, agent.token);
  const asAcc = client(srv.base, acc.token);
  assert.equal((await asAgent(`/app/leases/${l.id}/terms/percentage`, { method: 'POST', form: { rate_pct: '6', breakpoint_type: 'natural', report_due_day: '20' } })).status, 303);
  const bad = await asAgent(`/app/leases/${l.id}/terms/percentage`, { method: 'POST', form: { rate_pct: '150' } });
  assert.match(bad.headers.get('location'), /error=/);
  assert.notEqual((await asAgent(`/app/leases/${l.id}/sales`, { method: 'POST', form: { period: '2025-01', gross_sales: '5000' } })).status, 303, 'leasing agents cannot record sales');
  assert.equal(PR.reportsFor(l.id).length, 0);
  assert.equal((await asAcc(`/app/leases/${l.id}/sales`, { method: 'POST', form: { period: '2025-01', gross_sales: '5000' } })).status, 303);
  const page = await asAcc(`/app/leases/${l.id}/terms`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Percentage rent/);
  assert.match(page.text, /Record a month&#39;s sales|Record a month's sales/);
  assert.match(page.text, /\$5,000\.00/);
  assert.doesNotMatch((await asAgent(`/app/leases/${l.id}/terms`)).text, /Record a month/, 'no sales form without accounting');
});
