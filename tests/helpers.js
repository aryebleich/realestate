'use strict';
// Shared test setup: a fresh temporary database per test file (node --test
// runs each file in its own process), the real app on a random port, and a
// tiny client that can act as a given user.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-test-'));
process.env.DATA_DIR = dataDir;

const store = require('../db');
const { createApp } = require('../server');

const SESSION_COOKIE = '__Host-sid';

function testConfig(overrides = {}) {
  return {
    siteName: 'Test Realty',
    publicBaseUrl: 'https://realestate.test',
    cookieSecure: true,
    adminUser: 'admin',
    adminPassword: 'legacy-pass',
    adminEmails: [],
    defaultOwnerEmail: '',
    google: { clientId: 'test-client-id', clientSecret: 'test-secret', redirectUri: 'https://realestate.test/auth/google/callback' },
    ...overrides,
  };
}

async function startServer(config = testConfig(), deps = {}) {
  const app = createApp(config, deps);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

/** A client that sends requests with the given session token (or none). */
function client(base, token) {
  return async function request(pathname, { method = 'GET', form, json, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.cookie = `${SESSION_COOKIE}=${token}`;
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      h['content-type'] = 'application/x-www-form-urlencoded';
    }
    if (json !== undefined) {
      body = JSON.stringify(json);
      h['content-type'] = 'application/json';
    }
    const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, text, json: parsed, headers: res.headers };
  };
}

let n = 0;
function makeUser(name, extra = {}) {
  n += 1;
  const user = store.upsertGoogleUser(
    { sub: `sub-${name}-${n}`, email: `${name.toLowerCase()}${n}@example.com`, name },
    extra
  );
  return { user, token: store.createSession(user.id) };
}

module.exports = { store, dataDir, testConfig, startServer, client, makeUser, SESSION_COOKIE };
