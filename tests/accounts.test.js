'use strict';
// Email + password accounts: sign up, verify, sign in, reset, and the rules
// that keep an unverified address from reaching anyone else's records.

const test = require('node:test');
const assert = require('node:assert/strict');
const { store, startServer, testConfig, client, makeUser } = require('./helpers');
const R = require('../lib/resources');
const accounts = require('../lib/accounts');

const { db } = store;
let srv;
const anon = () => client(srv.base);
const cookieOf = (res) => (res.headers.get('set-cookie') || '').match(/__Host-sid=([^;]+)/)?.[1];
const lastMail = (to, kind) => db.prepare('SELECT * FROM email_outbox WHERE to_email = ? AND kind = ? ORDER BY id DESC').get(to, kind);
const tokenIn = (mail, path) => mail.body_text.match(new RegExp(`${path}\\?token=([\\w-]+)`))[1];

test.before(async () => { srv = await startServer(testConfig({ requireEmailVerification: true })); });
test.after(() => srv.close());

test('passwords are hashed with scrypt and checked in constant time', () => {
  const h = accounts.hashPassword('correct horse battery');
  assert.match(h, /^scrypt\$32768\$8\$1\$/);
  assert.ok(!h.includes('correct'));
  assert.equal(accounts.verifyPassword('correct horse battery', h), true);
  assert.equal(accounts.verifyPassword('correct horse batterz', h), false);
  assert.ok(accounts.passwordProblems('short').length);
  assert.ok(accounts.passwordProblems('password123').length);
  assert.ok(accounts.passwordProblems('maria-is-the-best', { email: 'maria@example.com' }).length);
  assert.deepEqual(accounts.passwordProblems('river otter lantern'), []);
});

test('sign up, confirm the email, then sign in with the password', async () => {
  // Sign-in and sign-up live on the homepage card; the old addresses redirect there.
  const card = await anon()('/');
  assert.match(card.text, /id="sign-in"/);
  assert.match(card.text, /action="\/login"/);
  assert.match(card.text, /action="\/signup"/);
  const toLogin = await anon()('/login?next=%2Fapp%2Fleases');
  assert.equal(toLogin.status, 303);
  assert.equal(toLogin.headers.get('location'), '/?next=%2Fapp%2Fleases#sign-in');
  const toSignup = await anon()('/signup');
  assert.equal(toSignup.headers.get('location'), '/?auth=signup&next=%2Fapp#sign-in');
  const signupTab = await anon()('/?auth=signup');
  assert.match(signupTab.text, /data-auth-panel="login" hidden/);
  assert.equal((await anon()('/forgot-password')).status, 200);
  const bad = await anon()('/signup', { method: 'POST', form: { name: 'Sam', email: 'nope', password: 'short' } });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /valid email/);
  assert.match(bad.text, /data-auth-panel="signup">/, 'errors come back on the homepage card, sign-up tab open');
  const res = await anon()('/signup', { method: 'POST', form: { name: 'Sam Signup', email: 'Sam@Example.com', password: 'river otter lantern' } });
  assert.equal(res.status, 200);
  assert.match(res.text, /Check your email/);
  const user = store.getUserByEmail('sam@example.com');
  assert.ok(user && !user.email_verified_at);
  assert.ok(!JSON.stringify(user).includes('river otter'), 'no plain password stored');

  // Wrong password and unknown accounts get the same answer.
  const wrong = await anon()('/login', { method: 'POST', form: { email: 'sam@example.com', password: 'river otter lantern!' } });
  const none = await anon()('/login', { method: 'POST', form: { email: 'ghost@example.com', password: 'river otter lantern' } });
  assert.equal(wrong.status, 401);
  assert.equal(none.status, 401);
  assert.equal(wrong.text.match(/alert-error[^<]*>([^<]+)/)[1], none.text.match(/alert-error[^<]*>([^<]+)/)[1]);

  const ok = await anon()('/login', { method: 'POST', form: { email: 'SAM@example.com', password: 'river otter lantern', next: '//evil.example' } });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/', 'no open redirect');
  const sid = cookieOf(ok);
  assert.ok(sid);
  const home = await client(srv.base, sid)('/app');
  assert.match(home.text, /Confirm your email/);

  const mail = lastMail('sam@example.com', 'verify_email');
  const token = tokenIn(mail, '/verify-email');
  const v = await anon()(`/verify-email?token=${token}`);
  assert.equal(v.status, 303);
  assert.ok(store.getUserByEmail('sam@example.com').email_verified_at);
  assert.equal((await anon()(`/verify-email?token=${token}`)).status, 400, 'links are single-use');
});

test('signing up with an existing email reveals nothing and changes nothing', async () => {
  const owner = makeUser('Existing');
  const before = store.getUser(owner.user.id);
  const res = await anon()('/signup', { method: 'POST', form: { name: 'Mallory', email: owner.user.email, password: 'river otter lantern' } });
  assert.equal(res.status, 200);
  assert.match(res.text, /Check your email/);
  assert.deepEqual(store.getUser(owner.user.id), before);
  assert.ok(lastMail(owner.user.email, 'account_exists'));
  const login = await anon()('/login', { method: 'POST', form: { email: owner.user.email, password: 'river otter lantern' } });
  assert.equal(login.status, 401);
});

test('an unverified account is never linked to resident records with that email', async () => {
  const mgr = makeUser('Manny'); R.grantRole(mgr.user.id, 'property_manager');
  await anon()('/signup', { method: 'POST', form: { name: 'Squatter', email: 'rita@example.com', password: 'river otter lantern' } });
  const squat = store.getUserByEmail('rita@example.com');
  const ax = R.accessFor(mgr.user);
  const p = R.create(ax, 'properties', { name: 'Elm', address_line1: '1 Elm', city: 'Austin' });
  const res = R.create(ax, 'residents', { first_name: 'Rita', last_name: 'Real', email: 'rita@example.com' });
  assert.equal(db.prepare('SELECT user_id FROM residents WHERE id = ?').get(res.id).user_id, null);
  assert.equal(R.accessFor(store.getUser(squat.id)).roles.has('resident'), false);
  // The real owner signs in with Google: the squatter's password and sessions stop working.
  const sid = cookieOf(await anon()('/login', { method: 'POST', form: { email: 'rita@example.com', password: 'river otter lantern' } }));
  store.upsertGoogleUser({ sub: 'google-rita', email: 'rita@example.com', name: 'Rita Real' });
  R.linkPeopleByEmail(squat.id, 'rita@example.com');
  assert.equal(store.getUser(squat.id).password_hash, null);
  assert.equal((await client(srv.base, sid)('/settings')).status, 303, 'old session ended');
  assert.equal(R.accessFor(store.getUser(squat.id)).roles.has('resident'), true);
  assert.ok(p.id);
});

test('password reset: same answer for unknown emails, one-time link, signs out everywhere', async () => {
  await anon()('/signup', { method: 'POST', form: { name: 'Rhea Reset', email: 'rhea@example.com', password: 'river otter lantern' } });
  const sid = cookieOf(await anon()('/login', { method: 'POST', form: { email: 'rhea@example.com', password: 'river otter lantern' } }));
  const a = await anon()('/forgot-password', { method: 'POST', form: { email: 'rhea@example.com' } });
  const b = await anon()('/forgot-password', { method: 'POST', form: { email: 'nobody@example.com' } });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(a.text.replace(/rhea@example\.com/g, 'X'), b.text.replace(/nobody@example\.com/g, 'X'));
  const token = tokenIn(lastMail('rhea@example.com', 'reset_password'), '/reset-password');
  assert.equal((await anon()(`/reset-password?token=${token}`)).status, 200);
  const weak = await anon()('/reset-password', { method: 'POST', form: { token, password: 'short' } });
  assert.equal(weak.status, 400);
  const done = await anon()('/reset-password', { method: 'POST', form: { token, password: 'violet meadow compass' } });
  assert.equal(done.status, 303);
  assert.equal((await anon()('/reset-password', { method: 'POST', form: { token, password: 'another long phrase' } })).status, 400, 'single use');
  assert.equal((await client(srv.base, sid)('/settings')).status, 303, 'old sessions ended');
  assert.equal((await anon()('/login', { method: 'POST', form: { email: 'rhea@example.com', password: 'violet meadow compass' } })).status, 303);
  assert.ok(store.getUserByEmail('rhea@example.com').email_verified_at, 'a reset proves the email');
});

test('signed-in users can change or add a password', async () => {
  const g = makeUser('Gina');
  const c = client(srv.base, g.token);
  assert.equal((await c('/settings/password', { method: 'POST', form: { password: 'violet meadow compass' } })).status, 303);
  assert.equal((await anon()('/login', { method: 'POST', form: { email: g.user.email, password: 'violet meadow compass' } })).status, 303);
  assert.equal((await c('/settings/password', { method: 'POST', form: { current_password: 'wrong one here', password: 'another long phrase' } })).status, 400);
});

test('sign-in attempts are rate limited per email', async () => {
  let last;
  for (let i = 0; i < 9; i++) last = await anon()('/login', { method: 'POST', form: { email: 'target@example.com', password: `guess-number-${i}` } });
  assert.equal(last.status, 429);
});

test('with email confirmation off, sign-up signs in at once but grants nothing by email alone', async () => {
  const open = await startServer(testConfig({ requireEmailVerification: false, adminEmails: ['boss@example.com'] }));
  try {
    const go = client(open.base);
    const res = await go('/signup', { method: 'POST', form: { name: 'Olive Open', email: 'olive@example.com', password: 'river otter lantern', next: '/app' } });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/app');
    const sid = cookieOf(res);
    assert.ok(sid, 'signed in straight away');
    const app = await client(open.base, sid)('/app');
    assert.equal(app.status, 200);
    assert.doesNotMatch(app.text, /Confirm your email/);
    assert.ok(!lastMail('olive@example.com', 'verify_email'), 'no confirmation email');

    const again = await go('/signup', { method: 'POST', form: { name: 'Olive Two', email: 'olive@example.com', password: 'river otter lantern' } });
    assert.equal(again.status, 400);
    assert.match(again.text, /already exists/);

    // Someone typing the admin's address does not become admin.
    const boss = await go('/signup', { method: 'POST', form: { name: 'Not Boss', email: 'boss@example.com', password: 'river otter lantern' } });
    assert.equal(boss.status, 303);
    assert.notEqual(store.getUserByEmail('boss@example.com').role, 'admin');
  } finally { await open.close(); }
});

test('make-admin script promotes an existing account found by the hash of its email', () => {
  const { execFileSync } = require('child_process');
  const crypto = require('crypto');
  const path = require('path');
  const u = accounts.signUp({ name: 'Hash Owner', email: 'hash.owner@example.com', password: 'river otter lantern' }, { publicBaseUrl: 'http://x', siteName: 'T', sendLink: false }).user;
  const hash = crypto.createHash('sha256').update('hash.owner@example.com').digest('hex');
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'scripts', 'make-admin.js'), hash], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(out, /is now an admin/);
  assert.ok(!out.includes('hash.owner'), 'the email is not printed');
  assert.equal(store.getUser(u.id).role, 'admin');
});
