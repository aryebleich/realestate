'use strict';
// 1099-NEC filing preparation: taxpayer numbers are checked and stored
// encrypted (never in pages or the audit trail), each property files under its
// payer, card-paid bills and vendors under the threshold are left out, missing
// details block the export, the export holds full numbers and is recorded,
// a filed filing is locked, and only staff who may see tax numbers get in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const accounting = require('../lib/accounting');
const T = require('../lib/tax1099');

const { db } = store;
const YEAR = 2026;
let srv; let adm; let admin; let acctAll; let acctOne; let pm; let P1; let P2; let vPlumb; let vCorp; let vSmall; let vCard;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const balanced = () => { const tb = accounting.trialBalance({ asOf: '2099-12-31' }); return tb.reduce((s, r) => s + r.debits, 0) === tb.reduce((s, r) => s + r.credits, 0); };

function paidBill(property, vendor, cents, paidOn, method = 'ach') {
  const acct = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'repairs'").get().id;
  const b = R.create(adm, 'bills', { property_id: property.id, vendor_id: vendor.id, account_id: acct, bill_date: paidOn, amount_cents: cents, description: 'Work' });
  accounting.approveBill(b.id, adm, { viaRule: false });
  accounting.payBill(b.id, { paid_on: paidOn, method }, adm);
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Ada'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P1 = R.create(adm, 'properties', { name: 'Oak Flats', property_type: 'multifamily', address_line1: '1 Oak', city: 'Troy', state: 'NY' });
  P2 = R.create(adm, 'properties', { name: 'Pine Plaza', property_type: 'commercial', address_line1: '2 Pine', city: 'Troy', state: 'NY' });
  vPlumb = R.create(adm, 'vendors', { company_name: 'Joe Plumbing', trade: 'plumbing', email: 'joe@example.com' });
  vCorp = R.create(adm, 'vendors', { company_name: 'BigCo Services', trade: 'cleaning' });
  vSmall = R.create(adm, 'vendors', { company_name: 'Tiny Fix', trade: 'general' });
  vCard = R.create(adm, 'vendors', { company_name: 'Card Paint', trade: 'painting' });
  paidBill(P1, vPlumb, 250000, '2026-03-01');
  paidBill(P2, vPlumb, 90000, '2026-05-01'); // Pine Plaza files under its LLC
  paidBill(P1, vPlumb, 700000, '2025-06-01'); // other year
  paidBill(P1, vCorp, 500000, '2026-04-01');
  paidBill(P1, vSmall, 199999, '2026-04-02');
  paidBill(P1, vCard, 400000, '2026-04-03', 'card');
  acctAll = makeUser('Alma');
  staff.assign(adm, acctAll.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'accountant'").get().id, all_properties: true });
  acctOne = makeUser('Omar');
  staff.assign(adm, acctOne.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'accountant'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(acctOne.user.id, P1.id);
  pm = makeUser('Pam');
  staff.assign(adm, pm.user.id, { role_id: db.prepare("SELECT id FROM staff_roles WHERE key = 'property_manager'").get().id });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(pm.user.id, P1.id);
});
test.after(() => srv.close());

test('taxpayer numbers are checked', () => {
  assert.equal(T.cleanTin('12-3456789', 'ein'), '123456789');
  assert.throws(() => T.cleanTin('00-3456789', 'ein'), /never starts with 00/);
  assert.throws(() => T.cleanTin('12345678', 'ein'), /9 digits/);
  assert.throws(() => T.cleanTin('666-12-3456', 'ssn'), /not a valid/);
  assert.throws(() => T.cleanTin('123-00-4567', 'ssn'), /not a valid/);
  assert.equal(T.cleanTin('912-70-1234', 'ssn'), '912701234', 'ITINs are accepted');
  assert.equal(T.formatTin('123456789', 'ssn'), '123-45-6789');
  assert.equal(T.mask('6789', 'ein'), '••-•••6789');
});

test('payers, vendor details, prepare, export, file: the whole flow', async () => {
  const a = client(srv.base, acctAll.token);
  let page = (await a(`/app/accounting/1099?year=${YEAR}`)).text;
  assert.match(page, /Add a payer/);
  assert.match(loc(await a('/app/accounting/1099/payers', { method: 'POST', form: { name: 'Terra Mgmt LLC', tin_type: 'ein', tin: '00-1234567' } })), /never starts with 00/);
  await a('/app/accounting/1099/payers', { method: 'POST', form: { name: 'Terra Mgmt LLC', tin_type: 'ein', tin: '12-3456789', address_line1: '9 Main St', city: 'Albany', state: 'NY', zip: '12207', phone: '518-555-0100' } });
  await a('/app/accounting/1099/payers', { method: 'POST', form: { name: 'Pine Plaza LLC', tin_type: 'ein', tin: '98-7654321', address_line1: '2 Pine', city: 'Troy', state: 'NY', zip: '12180' } });
  const [main, pine] = [T.payers().find((p) => p.name === 'Terra Mgmt LLC'), T.payers().find((p) => p.name === 'Pine Plaza LLC')];
  assert.equal(main.is_default, 1, 'the first payer is the default');
  assert.equal(main.tin_last4, '6789');
  await a('/app/accounting/1099/properties', { method: 'POST', form: { [`p${P2.id}`]: String(pine.id), [`p${P1.id}`]: '' } });
  page = (await a('/app/accounting/1099/payers')).text;
  assert.match(page, /••-•••6789/);
  assert.doesNotMatch(page, /3456789|123456789/);

  let res = await a('/app/accounting/1099/prepare', { method: 'POST', form: { year: String(YEAR), payer_id: String(main.id) } });
  const fid = Number(/filings\/(\d+)/.exec(loc(res))[1]);
  let rv = T.review(fid);
  assert.deepEqual(rv.forms.map((x) => [x.company_name, x.amount_cents]).sort(), [['BigCo Services', 500000], ['Joe Plumbing', 250000]].sort(),
    'only the default payer\'s property, this year, over $2,000, not card-paid');
  assert.equal(rv.ready, false);
  page = (await a(`/app/accounting/1099/filings/${fid}`)).text;
  assert.match(page, /no taxpayer number, no legal name|no taxpayer number/);
  assert.match(loc(await a(`/app/accounting/1099/filings/${fid}/export.csv`, { headers: { referer: `${srv.base}/app/accounting/1099/filings/${fid}` } })), /Fix the items marked missing/);

  // Vendor details from the W-9; the corporation is exempt and left off.
  await a(`/app/accounting/1099/vendors/${vPlumb.id}`, { method: 'POST', form: [...Object.entries({ filing: String(fid), legal_name: 'Joseph Rivera', business_name: 'Joe Plumbing', tin_type: 'ssn', tin: '123-45-6780', address_line1: '5 Elm St', city: 'Troy', state: 'NY', zip: '12180' }), ['w9_on_file', '0'], ['w9_on_file', '1']] });
  await a(`/app/accounting/1099/vendors/${vCorp.id}`, { method: 'POST', form: { legal_name: 'BigCo Services Inc', tin_type: 'ein', tin: '45-6789012', exempt: '1', exempt_reason: 'C corporation', w9_on_file: '1', address_line1: '1 Corp Way', city: 'NYC', state: 'NY', zip: '10001' } });
  assert.equal(db.prepare('SELECT w9_on_file FROM vendors WHERE id = ?').get(vPlumb.id).w9_on_file, 1);
  await a('/app/accounting/1099/prepare', { method: 'POST', form: { year: String(YEAR), payer_id: String(main.id) } });
  rv = T.review(fid);
  assert.equal(rv.forms.find((x) => x.vendor_id === vCorp.id).included, 0, 'exempt vendors are left off');
  assert.equal(rv.ready, true);
  page = (await a(`/app/accounting/1099/filings/${fid}`)).text;
  assert.match(page, /•••-••-6780/);
  assert.doesNotMatch(page, /123-45-6780|123456780/);

  // Nothing in the database or audit trail holds a full number in the clear.
  const everything = db.prepare("SELECT group_concat(COALESCE(before_json, '') || COALESCE(after_json, ''), '') AS t FROM audit_log").get().t;
  for (const n of ['123456780', '456789012', '123456789']) assert.ok(!everything.includes(n), 'no full TIN in the audit trail');
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'vendor_tax_profiles'").get(), 'profile changes are audited');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM tax_id_secrets').all()).includes('123456780'));

  assert.match(loc(await a(`/app/accounting/1099/filings/${fid}/filed`, { method: 'POST', form: { filed_on: '2027-01-20' }, headers: { referer: `${srv.base}/app/accounting/1099/filings/${fid}` } })), /Download the file/);
  res = await a(`/app/accounting/1099/filings/${fid}/export.csv`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="1099-nec-2026-payer-\d+\.csv"/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const rows = accounting.parseCsv(res.text);
  assert.deepEqual(rows[0], T.EXPORT_COLUMNS);
  assert.equal(rows.length, 2);
  const row = Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
  assert.equal(row['Payer TIN'], '12-3456789');
  assert.equal(row['Recipient Name'], 'Joseph Rivera');
  assert.equal(row['Recipient TIN'], '123-45-6780');
  assert.equal(row['Recipient TIN Type'], 'SSN');
  assert.equal(row['Box 1 Nonemployee Compensation'], '2500.00');
  assert.ok(T.getFiling(fid).exported_by === acctAll.user.id, 'who downloaded it is recorded');

  await a(`/app/accounting/1099/filings/${fid}/filed`, { method: 'POST', form: { filed_on: '2027-01-20', filed_via: 'IRIS', confirmation: 'ABC123' } });
  assert.equal(T.getFiling(fid).status, 'filed');
  assert.match(loc(await a('/app/accounting/1099/prepare', { method: 'POST', form: { year: String(YEAR), payer_id: String(main.id) }, headers: { referer: `${srv.base}/app/accounting/1099` } })), /already recorded as filed/);
  assert.match(loc(await a(`/app/accounting/1099/filings/${fid}/forms/${vPlumb.id}`, { method: 'POST', form: { action: 'exclude' }, headers: { referer: `${srv.base}/app/accounting/1099/filings/${fid}` } })), /Only a draft/);
  page = (await a(`/app/accounting/1099/filings/${fid}`)).text;
  assert.match(page, /This filing is locked/);
  assert.match((await a(`/app/accounting/1099?year=${YEAR}`)).text, /filed 2027-01-20/);

  // The Pine Plaza LLC filing only sees Pine Plaza's bills (under the threshold).
  res = await a('/app/accounting/1099/prepare', { method: 'POST', form: { year: String(YEAR), payer_id: String(pine.id) } });
  const pid = Number(/filings\/(\d+)/.exec(loc(res))[1]);
  assert.equal(T.review(pid).forms.length, 0);
  await a(`/app/accounting/1099/filings/${pid}/void`, { method: 'POST' });
  assert.equal(T.getFiling(pid).status, 'void');
  assert.equal((await a(`/app/accounting/1099/filings/${pid}`)).status, 404);
  assert.ok(balanced());
});

test('only admins and accountants for all properties see tax numbers', async () => {
  for (const u of [acctOne, pm]) {
    const c = client(srv.base, u.token);
    assert.equal((await c('/app/accounting/1099/payers')).status, 404);
    assert.equal((await c(`/app/accounting/1099/vendors/${vPlumb.id}`)).status, 404);
    assert.equal((await c('/app/accounting/1099/prepare', { method: 'POST', form: { year: '2026', payer_id: '1' } })).status, 404);
    assert.equal((await c('/app/accounting/1099/filings/1/export.csv')).status, 404);
  }
  const page = (await client(srv.base, acctOne.token)('/app/accounting/1099?year=2026')).text;
  assert.match(page, /1099-NEC review/);
  assert.doesNotMatch(page, /Prepare filing/);
  assert.equal((await client(srv.base, admin.token)('/app/accounting/1099/payers')).status, 200);
});

test('recipient copies: print, mail, and portal delivery only with the vendor\'s own consent', async () => {
  const a = client(srv.base, acctAll.token);
  const f = T.filingsFor(YEAR).find((x) => x.status === 'filed');
  const joe = makeUser('Joe'); R.grantRole(joe.user.id, 'vendor');
  db.prepare('UPDATE vendors SET user_id = ? WHERE id = ?').run(joe.user.id, vPlumb.id);
  const other = makeUser('Vic'); R.grantRole(other.user.id, 'vendor');
  db.prepare('UPDATE vendors SET user_id = ? WHERE id = ?').run(other.user.id, vSmall.id);

  // Staff copy: full payer number, shortened recipient number, box 1.
  let res = await a(`/app/accounting/1099/filings/${f.id}/copies`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.text, /Copy B/);
  assert.match(res.text, /12-3456789/);
  assert.match(res.text, /XXX-XX-6780/);
  assert.doesNotMatch(res.text, /123-45-6780|123456780/);
  assert.match(res.text, /\$ 2,500\.00/);
  assert.match(res.text, /Needs tax adviser review/);
  assert.doesNotMatch(res.text, /BigCo/, 'exempt vendors left off get no copy');

  // Electronic delivery needs the vendor's consent, given in their portal.
  const back = { headers: { referer: `${srv.base}/app/accounting/1099/filings/${f.id}` } };
  assert.match(loc(await a(`/app/accounting/1099/filings/${f.id}/deliver/${vPlumb.id}`, { method: 'POST', form: { method: 'electronic' }, ...back })), /has not agreed/);
  const j = client(srv.base, joe.token);
  let portal = (await j('/app/portal')).text;
  assert.match(portal, /I agree: send my tax forms here/);
  assert.match(portal, /needs tax adviser review/);
  assert.equal((await client(srv.base, other.token)('/app/portal/tax-consent', { method: 'POST', form: { vendor_id: String(vPlumb.id), action: 'give' } })).status, 404, 'only the vendor\'s own account can consent');
  await j('/app/portal/tax-consent', { method: 'POST', form: { vendor_id: String(vPlumb.id), action: 'give' } });
  assert.ok(T.hasConsent(T.consentFor(vPlumb.id)));
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'tax_consent'").get(joe.user.id), 'consent is confirmed in writing');
  let page = (await a(`/app/accounting/1099/filings/${f.id}`)).text;
  assert.match(page, /Send to portal/);
  await a(`/app/accounting/1099/filings/${f.id}/deliver/${vPlumb.id}`, { method: 'POST', form: { method: 'electronic', delivered_on: '2027-01-25' } });
  const note = db.prepare("SELECT * FROM notifications WHERE user_id = ? AND kind = 'tax_form'").get(joe.user.id);
  assert.match(note.title, /2026 Form 1099-NEC is ready/);
  assert.doesNotMatch(`${note.title} ${note.body}`, /6780|2,500/, 'the notice holds no tax details');
  const formId = Number(/tax-forms\/(\d+)/.exec(note.link)[1]);

  // The vendor opens it; nobody else can.
  portal = (await j('/app/portal')).text;
  assert.match(portal, /2026 Form 1099-NEC/);
  assert.equal((await client(srv.base, other.token)(`/app/portal/tax-forms/${formId}`)).status, 404);
  assert.equal((await client(srv.base, tenantLike().token)(`/app/portal/tax-forms/${formId}`)).status, 404);
  res = await j(`/app/portal/tax-forms/${formId}`);
  assert.equal(res.status, 200);
  assert.match(res.text, /XXX-XX-6780/);
  assert.ok(T.deliveriesFor(formId)[0].first_viewed_at, 'when it was first opened is recorded');
  page = (await a(`/app/accounting/1099/filings/${f.id}`)).text;
  assert.match(page, /sent 2027-01-25/);
  assert.match(page, /opened \d{4}-\d{2}-\d{2}/);

  // Withdrawing switches back to mail and is confirmed; mail is recorded by staff.
  await j('/app/portal/tax-consent', { method: 'POST', form: { vendor_id: String(vPlumb.id), action: 'withdraw' } });
  assert.equal(T.hasConsent(T.consentFor(vPlumb.id)), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND kind = 'tax_consent'").get(joe.user.id).n, 2);
  assert.match(loc(await a(`/app/accounting/1099/filings/${f.id}/deliver/${vPlumb.id}`, { method: 'POST', form: { method: 'electronic' }, ...back })), /has not agreed/);
  await a(`/app/accounting/1099/filings/${f.id}/deliver/${vPlumb.id}`, { method: 'POST', form: { method: 'mail', delivered_on: '2027-01-28' } });
  assert.match((await a(`/app/accounting/1099/filings/${f.id}`)).text, /mailed 2027-01-28/);
  assert.equal((await j(`/app/portal/tax-forms/${formId}`)).status, 200, 'a copy already sent stays available');

  for (const u of [acctOne, pm]) {
    const c = client(srv.base, u.token);
    assert.equal((await c(`/app/accounting/1099/filings/${f.id}/copies`)).status, 404);
    assert.equal((await c(`/app/accounting/1099/filings/${f.id}/deliver/${vPlumb.id}`, { method: 'POST', form: { method: 'mail' } })).status, 404);
  }
});

let tl = null;
function tenantLike() { if (!tl) { tl = makeUser('Tess'); R.grantRole(tl.user.id, 'resident'); } return tl; }
