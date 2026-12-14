'use strict';
// Screening with a consumer reporting agency: the agency list (who may change
// it, https links only, one default, retire but never delete), asking the
// applicant to complete screening (email with the agency link, no SSN asked),
// results with credit score details, and the adverse action notice naming the
// agency and disclosing the score and its key factors.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const S = require('../lib/screening');

const { db } = store;
let srv; let admin; let adm; let agent; let allAgent; let P; let unit;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const roleId = (key) => db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const lastMail = (to, kind) => db.prepare('SELECT * FROM email_outbox WHERE to_email = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(to, kind);

async function apply(email) {
  const res = await client(srv.base)(`/apply/${P.id}`, { method: 'POST', form: { first_name: 'Sam', last_name: 'Seeker', email, monthly_income: '5000', unit_id: String(unit.id), consent: '1' } });
  assert.equal(res.status, 303);
  return db.prepare('SELECT * FROM applications WHERE email = ?').get(email);
}

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Ann'); store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Cedar Flats', property_type: 'multifamily', address_line1: '3 Cedar', city: 'Reno', state: 'NV' });
  unit = R.create(adm, 'units', { property_id: P.id, unit_number: '4A', status: 'vacant', market_rent_cents: 150000 });
  db.prepare('INSERT INTO screening_policies (property_id, income_multiple, min_credit_score) VALUES (?, 3, 650)').run(P.id);
  agent = makeUser('Lea');
  staff.assign(adm, agent.user.id, { role_id: roleId('property_manager') });
  db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(agent.user.id, P.id);
  allAgent = makeUser('Lars');
  staff.assign(adm, allAgent.user.id, { role_id: roleId('leasing_agent'), all_properties: true });
});
test.after(() => srv.close());

test('the agency list: who may change it, https only, one default, retire not delete', async () => {
  const a = client(srv.base, agent.token);
  assert.match((await a('/app/leasing/agencies')).text, /Admins and leasing staff who work on every property/);
  assert.equal((await a('/app/leasing/agencies', { method: 'POST', form: { name: 'X', address: 'Y', phone: '1' } })).status, 404);
  const ad = client(srv.base, admin.token);
  assert.match(loc(await ad('/app/leasing/agencies', { method: 'POST', form: { name: 'Acme Screening' } })), /mailing address and phone/);
  assert.match(loc(await ad('/app/leasing/agencies', { method: 'POST', form: { name: 'Acme Screening', address: '1 Main St\nChester, PA 19016', phone: '800-555-0100', invite_url: 'http://acme.example/apply' } })), /must start with https/);
  await ad('/app/leasing/agencies', { method: 'POST', form: { name: 'Acme Screening', address: '1 Main St\nChester, PA 19016', phone: '800-555-0100', website: 'https://acme.example', invite_url: 'https://acme.example/apply/landlord-42' } });
  const all = client(srv.base, allAgent.token);
  await all('/app/leasing/agencies', { method: 'POST', form: { name: 'Local Check', address: '9 Elm\nReno, NV 89501', phone: '775-555-0199', is_default: '1' } });
  const [first, second] = [S.agencies().find((g) => g.name === 'Acme Screening'), S.agencies().find((g) => g.name === 'Local Check')];
  assert.equal(first.is_default, 0, 'only one default');
  assert.equal(second.is_default, 1);
  await ad(`/app/leasing/agencies/${second.id}/active`, { method: 'POST', form: { active: '0' } });
  assert.equal(S.getAgency(second.id).active, 0);
  assert.ok(S.getAgency(second.id), 'retired, not deleted');
  assert.deepEqual(S.agencies().map((g) => g.name), ['Acme Screening']);
  assert.match((await ad('/app/leasing/agencies')).text, /retired/);
});

test('ask the applicant to complete screening: email with the agency link, no SSN by email', async () => {
  const app = await apply('sam1@example.com');
  const a = client(srv.base, agent.token);
  let page = (await a(`/app/leasing/applications/${app.id}`)).text;
  assert.match(page, /Ask the applicant to complete screening/);
  const acme = S.agencies().find((g) => g.name === 'Acme Screening');
  const res = await a(`/app/leasing/applications/${app.id}/request-screening`, { method: 'POST', form: { agency_id: String(acme.id) } });
  assert.match(loc(res), /complete screening with Acme Screening/);
  const after = db.prepare('SELECT * FROM applications WHERE id = ?').get(app.id);
  assert.equal(after.status, 'screening');
  assert.equal(after.screening_status, 'requested');
  assert.equal(after.screening_agency_id, acme.id);
  const mail = lastMail('sam1@example.com', 'screening_request');
  assert.match(mail.body_text, /https:\/\/acme\.example\/apply\/landlord-42/);
  assert.match(mail.body_text, /we never ask for them by email/);
  page = (await a(`/app/leasing/applications/${app.id}`)).text;
  assert.match(page, /waiting for the report/);
  assert.match(page, /Send the request again/);
  // Another manager's staff cannot.
  const other = makeUser('Outsider');
  assert.equal((await client(srv.base, other.token)(`/app/leasing/applications/${app.id}/request-screening`, { method: 'POST', form: {} })).status, 404);
});

test('a denial notice names the agency and discloses the credit score and its key factors', async () => {
  const app = db.prepare("SELECT * FROM applications WHERE email = 'sam1@example.com'").get();
  const acme = S.agencies().find((g) => g.name === 'Acme Screening');
  const a = client(srv.base, agent.token);
  let page = (await a(`/app/leasing/applications/${app.id}`)).text;
  assert.match(page, /Needs attorney review/);
  assert.match(page, /See the notice a denial sends/);
  await a(`/app/leasing/applications/${app.id}/screening`, { method: 'POST', form: {
    agency_id: String(acme.id), credit_score: '610', score_range: '350 to 850', score_date: '2026-12-01', report_reference: 'R-778',
    score_factors: 'Too many recent inquiries\nHigh balances on revolving accounts\n\nShort credit history\nMissed payments\nA fifth one is dropped',
  } });
  const s = JSON.parse(db.prepare('SELECT screening_json FROM applications WHERE id = ?').get(app.id).screening_json);
  assert.equal(s.score_factors.length, 4);
  page = (await a(`/app/leasing/applications/${app.id}`)).text;
  assert.match(page, /does not meet/);
  const res = await a(`/app/leasing/applications/${app.id}/decide`, { method: 'POST', form: { decision: 'denied', reason: 'Credit score below the written minimum of 650' } });
  assert.equal(res.status, 303);
  const notice = lastMail('sam1@example.com', 'adverse_action').body_text;
  assert.match(notice, /Reason: Credit score below the written minimum of 650/);
  assert.match(notice, /consumer report \(reference R-778\) from:/);
  assert.match(notice, /Acme Screening\n {2}1 Main St\n {2}Chester, PA 19016\n {2}800-555-0100/);
  assert.match(notice, /Your score: 610 \(scores range from 350 to 850\), as of 2026-12-01/);
  assert.match(notice, /- Too many recent inquiries/);
  assert.doesNotMatch(notice, /A fifth one/);
  assert.match(notice, /free copy of any consumer report used, from the agency named above/);
});

test('without an agency the notice keeps the general FCRA wording; manual entry still works', async () => {
  const app = await apply('sam2@example.com');
  const L = require('../lib/leasing');
  L.recordScreening(app.id, { evictions_in_lookback: '0' }, R.accessFor(agent.user));
  L.decide(app.id, { decision: 'approved', conditions: 'A cosigner' }, R.accessFor(agent.user), { siteName: 'Cedar Mgmt' });
  const notice = lastMail('sam2@example.com', 'adverse_action').body_text;
  assert.match(notice, /approved with conditions/);
  assert.match(notice, /Conditions: A cosigner/);
  assert.match(notice, /from the agency that provided it/);
  assert.doesNotMatch(notice, /Your score/);
  assert.match(notice, /Cedar Mgmt$/);
  assert.throws(() => S.request(app.id, null, null), /already been decided/);
});
