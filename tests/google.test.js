'use strict';
// Google sign-in: ID token verification and the full redirect/callback flow.
// Tokens are signed with a locally generated key and checked by the real
// verification code (only Google's key set and token endpoint are swapped).

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } = require('jose');
const { store, testConfig, startServer, client, SESSION_COOKIE } = require('./helpers');
const { createGoogleClient } = require('../lib/google');

const CLIENT_ID = 'test-client-id';
let signingKey, otherKey, keys;

test.before(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  keys = createLocalJWKSet({ keys: [jwk] });
});

function idToken(claims = {}, { key = signingKey, expiresIn = '5m' } = {}) {
  return new SignJWT({
    email: 'dana@example.com', email_verified: true, name: 'Dana', nonce: 'n-1', ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(claims.iss || 'https://accounts.google.com')
    .setAudience(claims.aud || CLIENT_ID)
    .setSubject(claims.sub || 'google-sub-dana')
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

const googleClient = (fetchImpl) =>
  createGoogleClient({ clientId: CLIENT_ID, clientSecret: 's', redirectUri: 'https://realestate.test/auth/google/callback', keys, fetchImpl });

test('a valid Google ID token is accepted', async () => {
  const who = await googleClient().verifyIdToken(await idToken(), 'n-1');
  assert.deepEqual(who, { sub: 'google-sub-dana', email: 'dana@example.com', name: 'Dana' });
});

test('bad ID tokens are rejected', async () => {
  const g = googleClient();
  await assert.rejects(g.verifyIdToken(await idToken({ aud: 'someone-elses-app' }), 'n-1'), 'wrong audience');
  await assert.rejects(g.verifyIdToken(await idToken({ iss: 'https://evil.example' }), 'n-1'), 'wrong issuer');
  await assert.rejects(g.verifyIdToken(await idToken({}, { expiresIn: '-10m' }), 'n-1'), 'expired');
  await assert.rejects(g.verifyIdToken(await idToken({}, { key: otherKey }), 'n-1'), 'not signed by Google');
  await assert.rejects(g.verifyIdToken(await idToken({ email_verified: false }), 'n-1'), /not verified/);
  await assert.rejects(g.verifyIdToken(await idToken(), 'different-nonce'), /nonce/);
  await assert.rejects(g.verifyIdToken('not.a.jwt', 'n-1'));
});

test('full sign-in flow sets a secure session cookie', async (t) => {
  let issued; // what the fake Google token endpoint returns
  const fakeFetch = async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('code'), 'auth-code-1');
    assert.ok(body.get('code_verifier'), 'PKCE verifier is sent');
    return new Response(JSON.stringify({ id_token: issued }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const srv = await startServer(testConfig({ adminEmails: ['dana@example.com'] }), { googleClient: googleClient(fakeFetch) });
  t.after(() => srv.close());

  // 1. start: redirect to Google with state, nonce and PKCE
  const start = await fetch(`${srv.base}/auth/google?next=%2Fsaved`, { redirect: 'manual' });
  assert.equal(start.status, 303);
  const google = new URL(start.headers.get('location'));
  assert.equal(google.origin + google.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(google.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(google.searchParams.get('redirect_uri'), 'https://realestate.test/auth/google/callback');
  assert.equal(google.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(google.searchParams.get('scope'), 'openid email profile');
  const state = google.searchParams.get('state');
  const nonce = google.searchParams.get('nonce');
  const oauthCookie = start.headers.get('set-cookie');
  assert.match(oauthCookie, /^__Host-oauth=/);
  assert.match(oauthCookie, /HttpOnly/);
  assert.match(oauthCookie, /Secure/);
  assert.match(oauthCookie, /SameSite=Lax/);

  // 2. callback without the browser's state cookie is refused (login CSRF)
  const forged = await fetch(`${srv.base}/auth/google/callback?state=${state}&code=auth-code-1`, { redirect: 'manual' });
  assert.match(forged.headers.get('location'), /^\/login\?error=/);
  assert.doesNotMatch(forged.headers.get('set-cookie') || '', /__Host-sid=[^;]/);

  // 3. a fresh, correct callback signs the user in
  const start2 = await fetch(`${srv.base}/auth/google?next=%2Fsaved`, { redirect: 'manual' });
  const g2 = new URL(start2.headers.get('location'));
  const state2 = g2.searchParams.get('state');
  issued = await idToken({ nonce: g2.searchParams.get('nonce') });
  const cb = await fetch(`${srv.base}/auth/google/callback?state=${state2}&code=auth-code-1`, {
    redirect: 'manual',
    headers: { cookie: `__Host-oauth=${state2}` },
  });
  assert.equal(cb.status, 303);
  assert.equal(cb.headers.get('location'), '/saved');
  const session = cb.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(session, 'session cookie set');
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(session.includes(flag), flag);
  const token = session.split(';')[0].split('=')[1];

  const me = (await client(srv.base, token)('/api/me')).json;
  assert.equal(me.email, 'dana@example.com');
  assert.equal(me.role, 'admin', 'ADMIN_EMAILS grants the admin role');
  assert.ok(nonce);

  // 4. the same state cannot be replayed
  issued = await idToken({ nonce: g2.searchParams.get('nonce') });
  const replay = await fetch(`${srv.base}/auth/google/callback?state=${state2}&code=auth-code-1`, {
    redirect: 'manual', headers: { cookie: `__Host-oauth=${state2}` },
  });
  assert.match(replay.headers.get('location'), /^\/login\?error=/);

  // 5. sign out ends the session on the server
  const out = await client(srv.base, token)('/logout', { method: 'POST' });
  assert.equal(out.status, 303);
  assert.equal((await client(srv.base, token)('/api/me')).status, 401);
});

test('signing in again with the same verified email reuses the account', () => {
  const first = store.upsertGoogleUser({ sub: 'sub-erin', email: 'Erin@Example.com', name: 'Erin' });
  const again = store.upsertGoogleUser({ sub: 'sub-erin', email: 'erin@example.com', name: 'Erin' });
  assert.equal(first.id, again.id);
  assert.equal(again.email, 'erin@example.com');
  assert.throws(() => store.upsertGoogleUser({ sub: 'someone-else', email: 'erin@example.com', name: 'X' }), /different Google account/);
});

test('sign-in only redirects to local pages', async (t) => {
  const srv = await startServer(testConfig(), { googleClient: googleClient() });
  t.after(() => srv.close());
  const res = await fetch(`${srv.base}/auth/google?next=https://evil.example`, { redirect: 'manual' });
  const state = new URL(res.headers.get('location')).searchParams.get('state');
  const row = store.consumeOAuthState(state);
  assert.equal(row.return_to, '/');
});
