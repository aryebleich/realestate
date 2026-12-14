'use strict';
// Encryption for the few sensitive values the app must keep readable (full
// taxpayer numbers for 1099s). AES-256-GCM. The key comes from APP_SECRET_KEY
// (64 hex characters) or, when that is not set, from a key file created once
// in the data folder (secret.key, readable only by the app's user). Keep a
// copy of that file with your off-site backups: without it these values
// cannot be read back.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

let cached = null;
function key(env = process.env) {
  if (env.APP_SECRET_KEY) {
    if (!/^[0-9a-f]{64}$/i.test(env.APP_SECRET_KEY)) throw new Error('APP_SECRET_KEY must be 64 hex characters.');
    return Buffer.from(env.APP_SECRET_KEY, 'hex');
  }
  if (cached) return cached;
  const file = path.join(require('../db').DATA_DIR, 'secret.key');
  try {
    cached = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const k = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(file, `${k}\n`, { mode: 0o600, flag: 'wx' }); } catch (w) { if (w.code !== 'EEXIST') throw w; }
    cached = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  }
  if (cached.length !== 32) { cached = null; throw new Error('The secret key file is damaged.'); }
  return cached;
}

function seal(text, env) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(env), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return `s1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}

function open(sealed, env) {
  const [v, iv, tag, body] = String(sealed).split('.');
  if (v !== 's1') throw new Error('Unreadable sealed value.');
  const d = crypto.createDecipheriv('aes-256-gcm', key(env), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

module.exports = { seal, open };
