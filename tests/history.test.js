'use strict';
// Settings > Change history: admins only, filters, what changed, hidden secret
// fields, CSV export and the tamper check.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const { runWithContext } = require('../lib/audit');
const H = require('../lib/audit-history');

let srv; let admin; let adm; let mgr; let lease;
test.before(async () => {
  srv = await startServer();
  admin = makeUser('Hana');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  runWithContext({ userId: admin.user.id, ip: '203.0.113.9' }, () => {
    const p = R.create(adm, 'properties', { name: 'Birch Court', property_type: 'multifamily', address_line1: '1 Birch', city: 'Akron', state: 'OH' });
    const u = R.create(adm, 'units', { property_id: p.id, unit_number: '4A', status: 'vacant' });
    lease = R.create(adm, 'leases', { unit_id: u.id, status: 'active', start_date: '2026-01-01', end_date: '2026-12-31', rent_cents: 150000 });
    R.update(adm, 'leases', lease.id, { rent_cents: 155000 });
  });
  mgr = makeUser('Moe');
  const roleId = store.db.prepare("SELECT id FROM staff_roles WHERE key = 'property_manager'").get().id;
  staff.assign(adm, mgr.user.id, { role_id: roleId, all_properties: '1' });
});
test.after(() => srv.close());

test('admins see who changed what; other staff cannot open the page', async () => {
  const a = client(srv.base, admin.token);
  const page = await a('/app/settings/history');
  assert.equal(page.status, 200);
  assert.match(page.text, /Change history/);
  assert.match(page.text, /Hana/);
  assert.match(page.text, /203\.0\.113\.9/);
  // The rent change shows old and new values and links to the lease.
  const changed = (await a(`/app/settings/history?type=leases&action=update&id=${lease.id}`)).text;
  assert.match(changed, /Rent<\/span>\s*<span class="history-old">\$1,500\.00<\/span> → <span>\$1,550\.00<\/span>/);
  assert.match(changed, new RegExp(`href="/app/leases/${lease.id}"`));
  assert.match(changed, /1 entry/);
  assert.match((await a('/app/settings/history?action=delete')).text, /Nothing matches these filters/);
  assert.match((await a('/app/menu')).text, /Change history/);
  for (const path of ['/app/settings/history', '/app/settings/history?format=csv']) {
    assert.equal((await client(srv.base, mgr.token)(path)).status, 404);
  }
});

test('CSV export and the tamper check', async () => {
  const a = client(srv.base, admin.token);
  const csv = await a('/app/settings/history?type=leases&format=csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /^"When \(UTC\)","Who","Action"/);
  assert.match(csv.text, /"Hana","Changed","Lease","\d+","[^"]*","Rent: \$1,500\.00 → \$1,550\.00[^"]*","203\.0\.113\.9"/);
  const ok = (await a('/app/settings/history?verify=1')).text;
  assert.match(ok, /entries check out/);
});

test('fields that could hold secrets are never shown; filters are cleaned', () => {
  const ch = H.changes({ action: 'update', before_json: JSON.stringify({ api_token: 'abc', name: 'A', updated_at: 'x' }), after_json: JSON.stringify({ api_token: 'def', name: 'B', updated_at: 'y' }) });
  assert.deepEqual(ch, [{ field: 'Api token', before: '(hidden)', after: '(hidden)' }, { field: 'Name', before: 'A', after: 'B' }]);
  const f = H.filters({ type: 'nope; DROP', action: 'explode', from: '2026-13-99x', actor: 'x', page: '-4' });
  assert.equal(f.type, ''); assert.equal(f.action, ''); assert.equal(f.from, ''); assert.equal(f.actor, ''); assert.equal(f.page, 1);
});
