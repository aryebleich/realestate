'use strict';
// Year-end CAM / operating expense reconciliation and lease credits. Ledger must balance.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const cam = require('../lib/cam');

let srv;
let adm;
let P;
const L = {};
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const balanced = () => {
  const tb = accounting.trialBalance({ asOf: '2099-12-31' });
  return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0);
};
const expense = (key, cents, date = '2025-06-15') => accounting.post({
  date, memo: `test ${key}`, source_type: 'test', property_id: P.id,
  lines: [{ account: key, debit: cents }, { account: 'cash', credit: cents }],
});
const estimate = (leaseId, category, cents, period) => accounting.createCharge({
  lease_id: leaseId, kind: 'other', amount_cents: cents, due_date: `${period}-01`, period, account_key: `${category}_recovery`, category,
});

test.before(async () => {
  srv = await startServer();
  const a = makeUser('Rex'); store.setUserRole(a.user.id, 'admin'); a.user.role = 'admin';
  adm = R.accessFor(a.user);
  P = R.create(adm, 'properties', { name: 'Harbor Plaza', property_type: 'commercial', address_line1: '9 Dock', city: 'Tampa', state: 'FL' });
  const unit = (n) => R.create(adm, 'units', { property_id: P.id, unit_number: n, status: 'occupied' });
  L.a = R.create(adm, 'leases', { unit_id: unit('A1').id, status: 'active', lease_type: 'nnn', pro_rata_share_pct: 25, start_date: '2024-01-01', end_date: '2029-12-31', rent_cents: 500000 });
  L.b = R.create(adm, 'leases', { unit_id: unit('B1').id, status: 'active', lease_type: 'modified_gross', pro_rata_share_pct: 10, start_date: '2025-07-01', end_date: '2030-06-30', rent_cents: 300000 });
  L.c = R.create(adm, 'leases', { unit_id: unit('C1').id, status: 'active', lease_type: 'gross', pro_rata_share_pct: 20, start_date: '2024-01-01', end_date: '2029-12-31', rent_cents: 400000 });
  // 2025 costs: CAM pool $80,000 (repairs + landscaping), tax $24,000, insurance $12,000; capital work is not recoverable.
  expense('repairs', 6000000); expense('grounds', 2000000); expense('taxes', 2400000); expense('insurance', 1200000); expense('capex', 5000000);
  expense('repairs', 999900, '2024-12-31'); // another year
  // Tenant A's 2025 estimates: CAM $1,500 a month, tax $1,500 a quarter, insurance $4,000 once.
  for (let m = 1; m <= 12; m++) estimate(L.a.id, 'cam', 150000, `2025-${String(m).padStart(2, '0')}`);
  for (const m of ['01', '04', '07', '10']) estimate(L.a.id, 'tax', 150000, `2025-${m}`);
  estimate(L.a.id, 'insurance', 400000, '2025-01');
});
test.after(() => srv.close());

test('the reconciliation works out each tenant\'s share from the ledger and their estimates', () => {
  const v = cam.view(P.id, 2025);
  assert.deepEqual(v.ledger, { cam: 8000000, tax: 2400000, insurance: 1200000 }, 'capital work and other years are left out');
  const line = (lease, cat) => v.lines.find((l) => l.lease_id === lease.id && l.category === cat);
  assert.equal(line(L.a, 'cam').share_cents, 2000000);
  assert.equal(line(L.a, 'cam').diff_cents, 200000, 'A owes $2,000 more CAM');
  assert.equal(line(L.a, 'tax').diff_cents, 0);
  assert.equal(line(L.a, 'insurance').diff_cents, -100000, 'A overpaid insurance by $1,000');
  assert.equal(line(L.b, 'cam').occupied_days, 184);
  assert.equal(line(L.b, 'cam').share_cents, Math.round(8000000 * 0.1 * 184 / 365), 'B pays for the half year it was there');
  assert.equal(line(L.b, 'tax'), undefined, 'modified gross pays CAM only');
  assert.ok(!v.lines.some((l) => l.lease_id === L.c.id), 'gross leases do not share costs');
});

test('posting bills shortfalls and credits overpayments; the books balance; undo restores everything', () => {
  const before = { a: accounting.leaseBalance(L.a.id), b: accounting.leaseBalance(L.b.id) };
  cam.saveDraft(P.id, 2025, { actual_cam: '80,000', actual_tax: '', actual_insurance: '12000' });
  cam.post(P.id, 2025, { due_date: '2026-03-01' });
  assert.throws(() => cam.post(P.id, 2025, {}), /already posted/);
  const bShare = Math.round(8000000 * 0.1 * 184 / 365);
  assert.equal(accounting.leaseBalance(L.a.id), before.a + 200000 - 100000);
  assert.equal(accounting.leaseBalance(L.b.id), before.b + bShare);
  const trueUp = store.db.prepare("SELECT c.*, a.system_key FROM charges c JOIN gl_accounts a ON a.id = c.account_id WHERE c.lease_id = ? AND c.description LIKE '2025 CAM reconciliation'").get(L.a.id);
  assert.equal(trueUp.amount_cents, 200000);
  assert.equal(trueUp.system_key, 'cam_recovery');
  const credit = store.db.prepare("SELECT * FROM lease_credits WHERE lease_id = ? AND status = 'active'").get(L.a.id);
  assert.equal(credit.amount_cents, 100000);
  assert.ok(accounting.leaseLedger(L.a.id).some((r) => r.type === 'credit' && r.counts), 'the credit shows on the tenant ledger');
  assert.ok(balanced(), 'the books balance after posting');
  assert.ok(cam.view(P.id, 2026).lines.filter((l) => l.lease_id === L.a.id && l.category === 'cam').every((l) => l.billed_cents === 0),
    'a true-up due next year is not counted as next year\'s estimate');

  cam.unpost(P.id, 2025);
  assert.equal(accounting.leaseBalance(L.a.id), before.a);
  assert.equal(accounting.leaseBalance(L.b.id), before.b);
  assert.ok(balanced(), 'the books balance after undo');
  assert.equal(cam.view(P.id, 2025).rec.status, 'draft');
});

test('a credit pays open charges, and voiding it reopens them', () => {
  const u = R.create(adm, 'units', { property_id: P.id, unit_number: 'D1', status: 'occupied' });
  const l = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2025-01-01', rent_cents: 100000 });
  const ch = accounting.createCharge({ lease_id: l.id, kind: 'fee', amount_cents: 5000, due_date: '2025-02-01' });
  const cr = accounting.createCredit({ lease_id: l.id, amount_cents: 5000, credit_date: '2025-02-02', description: 'goodwill' });
  assert.equal(store.db.prepare('SELECT status FROM charges WHERE id = ?').get(ch).status, 'paid');
  assert.equal(accounting.leaseBalance(l.id), 0);
  accounting.voidCredit(cr);
  assert.equal(store.db.prepare('SELECT status FROM charges WHERE id = ?').get(ch).status, 'open');
  assert.equal(accounting.leaseBalance(l.id), 5000);
  assert.ok(balanced());
});

test('the page follows staff roles: accountants post, leasing agents cannot open it', async () => {
  const acc = makeUser('Ada');
  staff.assign(adm, acc.user.id, { role_id: roleId('accountant'), all_properties: '1' });
  const go = client(srv.base, acc.token);
  const page = await go(`/app/properties/${P.id}/cam?year=2025`);
  assert.equal(page.status, 200);
  assert.match(page.text, /CAM reconciliation/);
  assert.match(page.text, /Post to tenant ledgers/);
  assert.equal((await go(`/app/properties/${P.id}/cam/2025/post`, { method: 'POST', form: { recalc: '0', due_date: '2026-03-01' } })).status, 303);
  assert.equal(cam.view(P.id, 2025).rec.status, 'posted');
  const again = await go(`/app/properties/${P.id}/cam/2025/post`, { method: 'POST', form: { recalc: '0' } });
  assert.match(again.headers.get('location'), /error=/, 'a second post is refused with a message');
  assert.equal((await go(`/app/properties/${P.id}/cam/2025/unpost`, { method: 'POST', form: {} })).status, 303);

  const agent = makeUser('Lea');
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  const blocked = await client(srv.base, agent.token)(`/app/properties/${P.id}/cam?year=2025`);
  assert.notEqual(blocked.status, 200);
  const hub = await client(srv.base, agent.token)(`/app/properties/${P.id}`);
  assert.doesNotMatch(hub.text, /CAM reconciliation/, 'no link without accounting access');
  assert.match((await client(srv.base, acc.token)(`/app/properties/${P.id}`)).text, /CAM reconciliation/);
});
