'use strict';
// Gives admin rights to an account that already exists, found by the SHA-256 of its
// lower-case email, so the email itself never appears in the repo or in deploy logs.
// Usage: node scripts/make-admin.js <sha256-hex>   (exit 2 when no account matches)
const crypto = require('crypto');
const store = require('../db');

const want = String(process.argv[2] || '').trim().toLowerCase();
if (!/^[0-9a-f]{64}$/.test(want)) { console.error('Give the SHA-256 (64 hex characters) of the email.'); process.exit(1); }
const sha = (s) => crypto.createHash('sha256').update(String(s).trim().toLowerCase()).digest('hex');
const user = store.db.prepare('SELECT id, email, role FROM users').all().find((u) => sha(u.email) === want);
if (!user) { console.error('No account with that email yet. Sign up first, then run this again.'); process.exit(2); }
if (user.role === 'admin') console.log(`Account ${user.id} is already an admin.`);
else { store.setUserRole(user.id, 'admin'); console.log(`Account ${user.id} is now an admin.`); }
