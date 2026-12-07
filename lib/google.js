'use strict';
// Google OAuth 2.0 / OpenID Connect (authorization code flow + PKCE).
//
// 1. /auth/google           -> redirect to Google with state, nonce and a PKCE challenge
// 2. /auth/google/callback  -> exchange the code for tokens (server to server)
// 3. verifyIdToken()        -> check the ID token's signature against Google's
//                              published keys, plus issuer, audience, expiry,
//                              nonce and email_verified, before trusting it.

const crypto = require('node:crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const pkceChallenge = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

let googleKeys;
function defaultKeys() {
  googleKeys ||= createRemoteJWKSet(new URL(JWKS_URL));
  return googleKeys;
}

function createGoogleClient({ clientId, clientSecret, redirectUri, keys, fetchImpl = fetch }) {
  const enabled = Boolean(clientId && clientSecret && redirectUri);

  function authorizationUrl({ state, nonce, codeVerifier }) {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${AUTH_URL}?${params}`;
  }

  async function exchangeCode(code, codeVerifier) {
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id_token) {
      throw new Error(`Google token exchange failed: ${body.error_description || body.error || res.status}`);
    }
    return body;
  }

  /** Verifies the ID token and returns { sub, email, name }. Throws if anything is off. */
  async function verifyIdToken(idToken, expectedNonce) {
    const { payload } = await jwtVerify(idToken, keys || defaultKeys(), {
      issuer: ISSUERS,
      audience: clientId,
      algorithms: ['RS256'],
      clockTolerance: 30,
    });
    if (!expectedNonce || payload.nonce !== expectedNonce) throw new Error('ID token nonce mismatch');
    if (!payload.email || payload.email_verified !== true) throw new Error('Google email is not verified');
    if (!payload.sub) throw new Error('ID token has no subject');
    return { sub: String(payload.sub), email: String(payload.email), name: payload.name ? String(payload.name) : '' };
  }

  return { enabled, redirectUri, authorizationUrl, exchangeCode, verifyIdToken };
}

module.exports = { createGoogleClient, randomToken, pkceChallenge, ISSUERS };
