'use strict';
// Text messages (Twilio adapter) with a recorded stand-in for Twilio: opt-in
// and consent, only opted-in people get texts, quiet hours in the configured
// time zone, sending and failures, signed STOP / START / HELP replies, and
// nothing goes out without Twilio keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, makeUser } = require('./helpers');
const store = require('../db');
const notify = require('../lib/notify');
const S = require('../lib/sms');

const { db } = store;
const KEYS = { TWILIO_ACCOUNT_SID: 'AC_test', TWILIO_AUTH_TOKEN: 'tok_test', TWILIO_FROM: '+15550001111', PUBLIC_BASE_URL: 'https://example.test' };
// Today at noon and 10:30pm in New York (17:00 and 03:30 UTC in winter, 16:00 / 02:30 in summer: both still fit).
const NOON_NY = new Date(Date.now() - (Date.now() % 86400000) + 17 * 3600000);
const NIGHT_NY = new Date(Date.now() - (Date.now() % 86400000) + 3.5 * 3600000);
let srv; let tenant; let quiet; const calls = []; let failNext = null;
const loc = (res) => decodeURIComponent(res.headers.get('location') || '');
const outbox = (uid) => db.prepare('SELECT * FROM sms_outbox WHERE user_id = ? ORDER BY id').all(uid);

async function reply(from, body, { sign = true } = {}) {
  const params = { From: from, Body: body, To: KEYS.TWILIO_FROM };
  const sig = sign ? S.signature(`${KEYS.PUBLIC_BASE_URL}/webhooks/twilio`, params, KEYS.TWILIO_AUTH_TOKEN) : 'bad';
  return fetch(`${srv.base}/webhooks/twilio`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body: new URLSearchParams(params) });
}

test.before(async () => {
  Object.assign(process.env, KEYS);
  S.adapter.fetch = async (url, opts) => {
    calls.push({ url, body: Object.fromEntries(new URLSearchParams(String(opts.body))), auth: opts.headers.authorization });
    if (failNext) { const f = failNext; failNext = null; return new Response(JSON.stringify(f), { status: 400 }); }
    return new Response(JSON.stringify({ sid: `SM${calls.length}` }), { status: 201 });
  };
  srv = await startServer();
  tenant = await makeUser('Tia Text');
  quiet = await makeUser('Quinn Quiet');
});
test.after(async () => { for (const k of Object.keys(KEYS)) delete process.env[k]; await srv?.close(); });

test('phone numbers are normalised and checked', () => {
  assert.equal(S.normalizePhone('(212) 555-0187'), '+12125550187');
  assert.equal(S.normalizePhone('1 212 555 0187'), '+12125550187');
  assert.equal(S.normalizePhone('+44 20 7946 0958'), '+442079460958');
  assert.equal(S.normalizePhone('555-0187'), null);
  assert.equal(S.normalizePhone('012 555 0187'), null);
  assert.equal(S.maskPhone('+12125550187'), '•••-•••-0187');
  assert.equal(S.keywordOf(' Stop. '), 'stop');
  assert.equal(S.keywordOf('unstop'), 'start');
  assert.equal(S.keywordOf('help?'), 'help');
  assert.equal(S.keywordOf('my sink leaks'), 'other');
});

test('opt in on the notifications page; only opted-in people get texts', async () => {
  const t = client(srv.base, tenant.token);
  let page = (await t('/app/notifications')).text;
  assert.match(page, /Turn on texts/);
  assert.match(page, /needs attorney review/);
  assert.match(loc(await t('/app/notifications/texts', { method: 'POST', form: { phone: '212 555 0187' } })), /Tick the box/);
  assert.match(loc(await t('/app/notifications/texts', { method: 'POST', form: { phone: '123', consent: 'yes' } })), /Enter a mobile number/);
  assert.match(loc(await t('/app/notifications/texts', { method: 'POST', form: { phone: '212 555 0187', consent: 'yes' } })), /texts=on/);
  const c = S.contactFor(tenant.user.id);
  assert.equal(c.phone, '+12125550187');
  assert.equal(c.consent_version, S.CONSENT_VERSION);
  page = (await t('/app/notifications')).text;
  assert.match(page, /•••-•••-0187/);
  assert.doesNotMatch(page, /5550187/);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'sms_contacts' AND entity_id = ?").get(String(tenant.user.id)), 'consent is in the audit trail');

  notify.notify(tenant.user.id, { kind: 'rent_reminder', title: 'Rent of $1,500.00 is due 2026-12-17', link: '/app/portal', email: true });
  notify.notify(tenant.user.id, { kind: 'info', title: 'In-app only' });
  notify.notify(quiet.user.id, { kind: 'rent_reminder', title: 'Rent is due', link: '/app/portal', email: true });
  const q = outbox(tenant.user.id);
  assert.equal(q.length, 1, 'only emailed notifications become texts');
  assert.match(q[0].body, /^Terrastone Realty: Rent of \$1,500\.00 is due 2026-12-17 https:\/\/example\.test\/app\/portal Reply STOP to opt out\.$/);
  assert.equal(outbox(quiet.user.id).length, 0, 'no text without opt-in');
});

test('texts wait for quiet hours to end, then send; failures retry then stop', async () => {
  calls.length = 0;
  assert.ok([21, 22, 23].includes(S.localHour(NIGHT_NY)));
  assert.equal(S.isQuiet(NIGHT_NY), true);
  assert.equal(S.isQuiet(NOON_NY), false);
  assert.equal(S.isQuiet(NIGHT_NY, { SMS_QUIET: 'off' }), false);
  assert.equal(S.isQuiet(NIGHT_NY, { SMS_TIMEZONE: 'America/Los_Angeles' }), false, '7:30pm on the west coast');
  assert.deepEqual(await S.sendOutbox({ now: NIGHT_NY }), { sent: 0, expired: 0, held: 'quiet hours' });
  assert.equal(calls.length, 0);
  const r = await S.sendOutbox({ now: NOON_NY });
  assert.equal(r.sent, 1);
  assert.equal(calls[0].body.To, '+12125550187');
  assert.equal(calls[0].body.From, KEYS.TWILIO_FROM);
  assert.match(calls[0].url, /Accounts\/AC_test\/Messages\.json$/);
  assert.equal(calls[0].auth, `Basic ${Buffer.from('AC_test:tok_test').toString('base64')}`);
  assert.equal(outbox(tenant.user.id)[0].status, 'sent');

  // A temporary failure retries; a carrier block (21610) opts the number out.
  S.queue(tenant.user.id, { kind: 'test', text: 'one' });
  failNext = { code: 30001, message: 'Queue overflow' };
  assert.equal((await S.sendOutbox({ now: NOON_NY })).failed, 1);
  assert.equal(outbox(tenant.user.id).at(-1).status, 'queued');
  failNext = { code: 21610, message: 'Attempt to send to unsubscribed recipient' };
  await S.sendOutbox({ now: NOON_NY });
  assert.equal(outbox(tenant.user.id).at(-1).status, 'failed');
  assert.ok(S.contactFor(tenant.user.id).opted_out_at, 'carrier STOP is respected');
  assert.equal(S.queue(tenant.user.id, { kind: 'test', text: 'two' }), null);
});

test('signed STOP / START / HELP replies; bad signatures are refused', async () => {
  assert.equal((await reply('+12125550187', 'START', { sign: false })).status, 403);
  let res = await reply('+12125550187', 'START');
  assert.equal(res.status, 200);
  assert.equal(S.contactFor(tenant.user.id).opted_out_at, null, 'START opts back in someone who agreed before');
  S.queue(tenant.user.id, { kind: 'test', text: 'queued before stop' });
  res = await reply('(212) 555-0187', 'Stop');
  assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  assert.ok(S.contactFor(tenant.user.id).opted_out_at);
  assert.equal(S.contactFor(tenant.user.id).opt_out_source, 'reply');
  assert.equal(outbox(tenant.user.id).at(-1).status, 'cancelled', 'queued texts are cancelled on STOP');
  res = await reply('+12125550187', 'help');
  assert.match(await res.text(), /<Message>Terrastone Realty: account texts\. Reply STOP/);
  await reply('+19175550000', 'hello there');
  const rows = db.prepare('SELECT keyword, matched FROM sms_inbound ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.keyword), ['start', 'stop', 'help', 'other']);
  assert.equal(rows.at(-1).matched, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE sql LIKE '%sms_inbound%' AND sql LIKE '%body%'").get().n, 0, 'message text is never stored');

  // Stopping from the page works too, and the page shows the stopped number.
  const t = client(srv.base, tenant.token);
  await t('/app/notifications/texts', { method: 'POST', form: { phone: '2125550187', consent: 'yes' } });
  assert.match(loc(await t('/app/notifications/texts', { method: 'POST', form: { action: 'stop' } })), /texts=off/);
  assert.match((await t('/app/notifications')).text, /You stopped texts to •••-•••-0187/);
});

test('without Twilio keys nothing is sent and the webhook is closed', async () => {
  const keep = { ...process.env };
  for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM']) delete process.env[k];
  try {
    calls.length = 0;
    const r = await S.sendOutbox({ now: NOON_NY });
    assert.equal(r.skipped, 'Twilio is not set up');
    assert.equal(calls.length, 0);
    assert.equal((await reply('+12125550187', 'STOP')).status, 404);
    const page = (await client(srv.base, quiet.token)('/app/notifications')).text;
    assert.match(page, /Turn on texts/);
  } finally { Object.assign(process.env, keep); }
});
