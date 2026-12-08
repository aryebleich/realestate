'use strict';
// Email + password accounts.
//
// - Passwords are hashed with scrypt (random salt, parameters stored with the
//   hash so they can be raised later). Plain passwords are never stored or logged.
// - A new account's email is unverified until its owner opens the emailed link.
//   Until then it is NOT linked to owner / resident / vendor records and never
//   becomes an admin, so signing up with someone else's address gains nothing.
// - Sign-in, sign-up and reset answer the same way whether or not an account
//   exists, so the forms cannot be used to find out who has an account.
// - Verification and reset links are single-use, expire, and only their
//   SHA-256 hash is stored. A reset signs every other session out.

const crypto = require('node:crypto');
const store = require('../db');
const mailer = require('./mailer');

const { db } = store;
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const MIN_LEN = 10;
const MAX_LEN = 200;
const COMMON = new Set(['password', 'password1', 'password12', 'password123', 'passw0rd', '1234567890', '12345678910', 'qwertyuiop',
  'qwerty1234', 'iloveyou12', 'letmein123', 'welcome123', 'abcdefghij', 'admin12345', 'changeme123', '0123456789', 'aaaaaaaaaa']);

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const err400 = (errors) => Object.assign(new Error(errors[0]), { status: 400, errors });
const normEmail = (e) => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password).normalize('NFKC'), salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, key] = parts;
  const expected = Buffer.from(key, 'base64');
  const got = crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(got, expected);
}
// Spent on unknown emails so a missing account takes as long as a wrong password.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

/** Problems with a new password (empty when it is acceptable). */
function passwordProblems(password, { email = '', name = '' } = {}) {
  const p = String(password || '');
  const out = [];
  if (p.length < MIN_LEN) out.push(`Use at least ${MIN_LEN} characters.`);
  if (p.length > MAX_LEN) out.push(`Use at most ${MAX_LEN} characters.`);
  const low = p.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(p)) out.push('That password is too common. Try a short phrase of a few words.');
  const local = normEmail(email).split('@')[0];
  if ((local.length >= 4 && low.includes(local)) || (name && name.length >= 4 && low.includes(name.toLowerCase()))) out.push("Don't use your name or email in the password.");
  return out;
}

function issueToken(userId, kind, hours) {
  // Older unused tokens of the same kind stop working.
  db.prepare("UPDATE auth_tokens SET used_at = datetime('now') WHERE user_id = ? AND kind = ? AND used_at IS NULL").run(userId, kind);
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO auth_tokens (user_id, kind, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', ?))`).run(userId, kind, sha256(token), `+${hours} hours`);
  return token;
}

/** Looks up a live token without using it up. */
function peekToken(token, kind) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  return db.prepare("SELECT * FROM auth_tokens WHERE token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > datetime('now')").get(sha256(token), kind) || null;
}

function consumeToken(token, kind) {
  const row = peekToken(token, kind);
  if (!row) return null;
  const done = db.prepare("UPDATE auth_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").run(row.id).changes;
  return done ? row : null;
}

function sendVerification(user, { publicBaseUrl, siteName }) {
  const token = issueToken(user.id, 'verify_email', 48);
  mailer.queue({
    userId: user.id, to: user.email, kind: 'verify_email', subject: `Confirm your email for ${siteName}`,
    body: `Hi ${user.display_name},\n\nConfirm your email address to finish setting up your ${siteName} account:\n${publicBaseUrl}/verify-email?token=${token}\n\nThe link works for 48 hours. If you didn't create this account, ignore this email.`,
  });
}

/**
 * Creates an unverified account and, when `sendLink` is on, emails a
 * confirmation link. If the email already has an account, that address gets a
 * "you already have an account" note (only with `sendLink`) and the caller
 * gets { created: false }.
 */
function signUp({ name, email, password }, { publicBaseUrl, siteName, sendLink = true }) {
  const e = normEmail(email);
  const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const errors = [];
  if (!n) errors.push('Enter your name.');
  if (!EMAIL_RE.test(e) || e.length > 254) errors.push('Enter a valid email address.');
  errors.push(...passwordProblems(password, { email: e, name: n }));
  if (errors.length) throw err400(errors);
  const existing = store.getUserByEmail(e);
  if (existing) {
    if (sendLink) mailer.queue({
      userId: existing.id, to: existing.email, kind: 'account_exists', subject: `You already have a ${siteName} account`,
      body: `Hi ${existing.display_name},\n\nSomeone (hopefully you) tried to create a new account with this email. You already have one.\n\nSign in: ${publicBaseUrl}/login\nForgot your password? ${publicBaseUrl}/forgot-password\n\nIf this wasn't you, you can ignore this email.`,
    });
    return { created: false };
  }
  const user = db.prepare("INSERT INTO users (email, display_name, role, password_hash, password_changed_at) VALUES (?, ?, 'user', ?, datetime('now')) RETURNING *")
    .get(e, n, hashPassword(password));
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(user.id);
  if (sendLink) sendVerification(user, { publicBaseUrl, siteName });
  return { created: true, user };
}

/** Returns the user for a correct email and password, otherwise null. */
function signIn(email, password) {
  const user = store.getUserByEmail(normEmail(email));
  const pw = String(password || '').slice(0, MAX_LEN);
  if (!user || !user.password_hash) { verifyPassword(pw, DUMMY_HASH); return null; }
  return verifyPassword(pw, user.password_hash) ? user : null;
}

/**
 * Marks the email verified and finishes setup: links owner / resident /
 * vendor records with this email and applies ADMIN_EMAILS.
 */
function markVerified(userId, { adminEmails = [] } = {}) {
  db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?").run(userId);
  const user = store.getUser(userId);
  if (adminEmails.includes(user.email.toLowerCase()) && user.role !== 'admin') db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(userId);
  require('./resources').linkPeopleByEmail(userId, user.email);
  return store.getUser(userId);
}

function verifyEmail(token, opts) {
  const row = consumeToken(token, 'verify_email');
  return row ? markVerified(row.user_id, opts) : null;
}

/** Emails a reset link if the account exists. Always looks the same to the caller. */
function requestReset(email, { publicBaseUrl, siteName }) {
  const user = store.getUserByEmail(normEmail(email));
  if (!user) return;
  const recent = db.prepare("SELECT COUNT(*) AS n FROM auth_tokens WHERE user_id = ? AND kind = 'reset_password' AND created_at > datetime('now', '-1 hour')").get(user.id).n;
  if (recent >= 3) return;
  const token = issueToken(user.id, 'reset_password', 1);
  mailer.queue({
    userId: user.id, to: user.email, kind: 'reset_password', subject: `Reset your ${siteName} password`,
    body: `Hi ${user.display_name},\n\nUse this link to choose a new password:\n${publicBaseUrl}/reset-password?token=${token}\n\nThe link works for 1 hour and only once. If you didn't ask for this, ignore this email; your password stays the same.`,
  });
}

/** Sets a new password from a reset link; proves the email, ends all sessions. */
function resetPassword(token, password, opts = {}) {
  const row = peekToken(token, 'reset_password');
  if (!row) throw err400(['This reset link has expired or was already used. Ask for a new one.']);
  const user = store.getUser(row.user_id);
  const problems = passwordProblems(password, { email: user.email, name: user.display_name });
  if (problems.length) throw err400(problems);
  if (!consumeToken(token, 'reset_password')) throw err400(['This reset link has expired or was already used. Ask for a new one.']);
  db.prepare("UPDATE users SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?").run(hashPassword(password), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  return markVerified(user.id, opts);
}

/** Changes (or, for Google-only accounts, adds) a password; signs other sessions out. */
function changePassword(userId, { current, password }, { keepSessionToken = null } = {}) {
  const user = store.getUser(userId);
  if (user.password_hash && !verifyPassword(String(current || '').slice(0, MAX_LEN), user.password_hash)) throw err400(['Your current password is not correct.']);
  const problems = passwordProblems(password, { email: user.email, name: user.display_name });
  if (problems.length) throw err400(problems);
  db.prepare("UPDATE users SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?").run(hashPassword(password), userId);
  const keep = keepSessionToken ? crypto.createHash('sha256').update(keepSessionToken).digest('hex') : '';
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(userId, keep);
}

module.exports = {
  hashPassword, verifyPassword, passwordProblems, signUp, signIn, verifyEmail, markVerified, sendVerification,
  requestReset, resetPassword, changePassword, peekToken, MIN_LEN, normEmail,
};
