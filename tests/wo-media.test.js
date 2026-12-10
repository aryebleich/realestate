'use strict';
// Photos and videos on work orders: residents report with media, vendors add
// before / after shots, staff keep files internal, and every file is checked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { startServer, client, makeUser, SESSION_COOKIE } = require('./helpers');
const R = require('../lib/resources');
const store = require('../db');
const staff = require('../lib/staff');
const WM = require('../lib/wo-media');

let srv; let pm; let admin; let adm; let P; let unit; let tenant; let other; let vend; let vendor;
const roleId = (key) => store.db.prepare('SELECT id FROM staff_roles WHERE key = ?').get(key).id;
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(100, 2)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(400, 3)]);
const FAKE_JPG = Buffer.from('<html><script>alert(1)</script></html>');

async function post(token, path, fields, files = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const [field, buf, type, name] of files) fd.append(field, new Blob([buf], { type }), name);
  return fetch(srv.base + path, { method: 'POST', body: fd, headers: { cookie: `${SESSION_COOKIE}=${token}` }, redirect: 'manual' });
}
const mediaRows = (woId) => store.db.prepare('SELECT * FROM work_order_media WHERE work_order_id = ? ORDER BY id').all(woId);

test.before(async () => {
  srv = await startServer();
  admin = makeUser('Mia');
  store.setUserRole(admin.user.id, 'admin'); admin.user.role = 'admin';
  adm = R.accessFor(admin.user);
  P = R.create(adm, 'properties', { name: 'Elm Flats', property_type: 'multifamily', address_line1: '5 Elm', city: 'Austin', state: 'TX' });
  unit = R.create(adm, 'units', { property_id: P.id, unit_number: '2B', status: 'occupied' });
  const lease = R.create(adm, 'leases', { unit_id: unit.id, status: 'active', start_date: '2025-01-01', end_date: '2030-12-31', rent_cents: 150000 });
  tenant = makeUser('Rita');
  const r = R.create(adm, 'residents', { first_name: 'Rita', last_name: 'Reyes', email: 'rita-media@example.com' });
  store.db.prepare('UPDATE residents SET user_id = ? WHERE id = ?').run(tenant.user.id, r.id);
  R.grantRole(tenant.user.id, 'resident');
  R.addLeaseResident(adm, lease.id, { resident_id: r.id });
  pm = makeUser('Pam');
  R.grantRole(pm.user.id, 'property_manager');
  store.db.prepare('INSERT INTO property_staff (user_id, property_id) VALUES (?, ?)').run(pm.user.id, P.id);
  other = makeUser('Otto');
  R.grantRole(other.user.id, 'resident');
  vend = makeUser('Vic');
  vendor = R.create(adm, 'vendors', { company_name: 'Drip Plumbing', trade: 'plumbing', email: 'drip@example.com' });
  store.db.prepare('UPDATE vendors SET user_id = ? WHERE id = ?').run(vend.user.id, vendor.id);
  R.grantRole(vend.user.id, 'vendor');
});
test.after(() => srv.close());

test('file checks look at the bytes, not only the name or type', () => {
  const tmp = (buf) => { const p = `${WM.DIR}/incoming/t-${Math.random().toString(36).slice(2)}`; fs.writeFileSync(p, buf); return p; };
  const files = [
    { originalname: 'a.jpg', mimetype: 'image/jpeg', size: JPG.length, path: tmp(JPG) },
    { originalname: 'b.mp4', mimetype: 'video/mp4', size: MP4.length, path: tmp(MP4) },
    { originalname: 'evil.jpg', mimetype: 'image/jpeg', size: FAKE_JPG.length, path: tmp(FAKE_JPG) },
    { originalname: 'x.pdf', mimetype: 'application/pdf', size: 10, path: tmp(Buffer.from('%PDF-1.4  ')) },
  ];
  const errors = WM.check(files);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /evil\.jpg: the file does not look like a photo/);
  assert.match(errors[1], /x\.pdf: upload photos/);
  WM.discard(files);
});

test('a resident reports a problem with a photo and a video', async () => {
  const res = await post(tenant.token, '/app/work_orders', { property_id: String(P.id), unit_id: String(unit.id), title: 'Leak under sink', category: 'plumbing', priority: 'high' },
    [['media', JPG, 'image/jpeg', 'sink.jpg'], ['media', MP4, 'video/mp4', 'drip.mp4']]);
  assert.equal(res.status, 303);
  const woId = Number(res.headers.get('location').match(/work_orders\/(\d+)/)[1]);
  assert.match(res.headers.get('location'), /media_added=2/);
  const rows = mediaRows(woId);
  assert.deepEqual(rows.map((m) => [m.stage, m.kind, m.uploader_role, m.visibility]), [['report', 'photo', 'resident', 'shared'], ['report', 'video', 'resident', 'shared']]);
  assert.ok(fs.existsSync(WM.filePath(rows[0])));
  assert.equal(rows[0].sha256.length, 64);
  // The property's manager gets an in-app note.
  assert.match(store.db.prepare('SELECT title FROM notifications WHERE user_id = ? ORDER BY id DESC').get(pm.user.id).title, /2 new files on .Leak under sink/);
  const t = client(srv.base, tenant.token);
  const page = await t(`/app/work_orders/${woId}`);
  assert.match(page.text, /Photos &amp; videos/);
  assert.match(page.text, /<video src="\/app\/work_orders\/\d+\/media\/\d+"/);
  const file = await t(`/app/work_orders/${woId}/media/${rows[0].id}`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/jpeg');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  // Video is served with range support so phones can seek.
  const part = await fetch(`${srv.base}/app/work_orders/${woId}/media/${rows[1].id}`, { headers: { cookie: `${SESSION_COOKIE}=${tenant.token}`, range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  // Someone else cannot see the files.
  assert.equal((await client(srv.base, other.token)(`/app/work_orders/${woId}/media/${rows[0].id}`)).status, 404);
  const portal = await t('/app/portal');
  assert.match(portal.text, /1 photo, 1 video/);
});

test('a bad file on a new request saves nothing', async () => {
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM work_orders').get().n;
  const res = await post(tenant.token, '/app/work_orders', { property_id: String(P.id), unit_id: String(unit.id), title: 'Fake photo' }, [['media', FAKE_JPG, 'image/jpeg', 'x.jpg']]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /does not look like a photo/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM work_orders').get().n, before);
});

test('vendors add before and after shots; staff keep files internal; who may remove', async () => {
  const wo = R.create(adm, 'work_orders', { property_id: P.id, unit_id: unit.id, title: 'Replace faucet', vendor_id: vendor.id, status: 'assigned' });
  assert.equal(wo.status, 'assigned');
  let res = await post(vend.token, `/app/work_orders/${wo.id}/media`, { caption: 'Old faucet' }, [['files', JPG, 'image/jpeg', 'before.jpg']]);
  assert.match(res.headers.get('location'), /media_added=1/);
  R.update(adm, 'work_orders', wo.id, { status: 'completed' });
  res = await post(vend.token, `/app/work_orders/${wo.id}/media`, {}, [['files', PNG, 'image/png', 'after.png']]);
  assert.match(res.headers.get('location'), /media_added=1/);
  res = await post(admin.token, `/app/work_orders/${wo.id}/media`, { stage: 'after', visibility: 'internal', caption: 'Invoice photo' }, [['files', JPG, 'image/jpeg', 'inv.jpg']]);
  assert.match(res.headers.get('location'), /media_added=1/);
  const rows = mediaRows(wo.id);
  assert.deepEqual(rows.map((m) => [m.stage, m.uploader_role, m.visibility]), [['before', 'vendor', 'shared'], ['after', 'vendor', 'shared'], ['after', 'staff', 'internal']]);
  // A vendor cannot mark a file internal or pick the "reported" stage.
  res = await post(vend.token, `/app/work_orders/${wo.id}/media`, { visibility: 'internal', stage: 'report' }, [['files', JPG, 'image/jpeg', 'x.jpg']]);
  const last = mediaRows(wo.id).pop();
  assert.equal(last.visibility, 'shared');
  // Internal files stay with the team.
  const v = client(srv.base, vend.token);
  assert.equal((await v(`/app/work_orders/${wo.id}/media/${rows[2].id}`)).status, 404);
  assert.doesNotMatch((await v(`/app/work_orders/${wo.id}`)).text, /Invoice photo/);
  assert.match((await client(srv.base, admin.token)(`/app/work_orders/${wo.id}`)).text, /Invoice photo/);
  // A vendor removes their own recent file, not the team's.
  res = await v(`/app/work_orders/${wo.id}/media/${last.id}/delete`, { method: 'POST', form: {} });
  assert.match(res.headers.get('location'), /media_removed=1/);
  assert.equal(mediaRows(wo.id).length, 3);
  assert.equal((await v(`/app/work_orders/${wo.id}/media/${rows[2].id}/delete`, { method: 'POST', form: {} })).status, 404);
  // An old file of their own is the team's to remove.
  store.db.prepare("UPDATE work_order_media SET created_at = datetime('now', '-2 days') WHERE id = ?").run(rows[0].id);
  res = await v(`/app/work_orders/${wo.id}/media/${rows[0].id}/delete`, { method: 'POST', form: {} });
  assert.match(decodeURIComponent(res.headers.get('location')), /Only the property team/);
  // Uploads go into the audit log.
  assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'work_order_media'").get().n >= 4);
});

test('residents cannot add to a closed request; maintenance staff can; deleting the order removes files', async () => {
  const res = await post(tenant.token, '/app/work_orders', { property_id: String(P.id), unit_id: String(unit.id), title: 'Door sticks' }, [['media', JPG, 'image/jpeg', 'door.jpg']]);
  const woId = Number(res.headers.get('location').match(/work_orders\/(\d+)/)[1]);
  R.update(adm, 'work_orders', woId, { status: 'completed' });
  const r2 = await post(tenant.token, `/app/work_orders/${woId}/media`, {}, [['files', JPG, 'image/jpeg', 'more.jpg']]);
  assert.match(decodeURIComponent(r2.headers.get('location')), /This work order is closed/);
  const mc = makeUser('Moe');
  staff.assign(adm, mc.user.id, { role_id: roleId('maintenance_coordinator'), all_properties: '1' });
  const r3 = await post(mc.token, `/app/work_orders/${woId}/media`, { stage: 'after' }, [['files', PNG, 'image/png', 'fixed.png']]);
  assert.match(r3.headers.get('location'), /media_added=1/);
  const agent = makeUser('Lena');
  staff.assign(adm, agent.user.id, { role_id: roleId('leasing_agent'), all_properties: '1' });
  const r4 = await post(agent.token, `/app/work_orders/${woId}/media`, {}, [['files', PNG, 'image/png', 'x.png']]);
  assert.equal(r4.status, 404, 'leasing staff do not work on maintenance');
  const files = mediaRows(woId).map((m) => WM.filePath(m));
  assert.equal(files.length, 2);
  R.remove(adm, 'work_orders', woId);
  assert.equal(mediaRows(woId).length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(files.every((f) => !fs.existsSync(f)));
});
