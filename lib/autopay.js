'use strict';
// Autopay (an adapter for Stripe ACH bank debits). Works only when Stripe is
// set up (STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET); without it the portal
// shows nothing and the daily job does nothing.
//
// 1. The tenant picks a day (1 to 28) and a limit, then saves a bank account
//    on Stripe's page (Checkout in setup mode). The account details never
//    reach this server; we keep Stripe's ids, the bank name and last 4 digits.
// 2. On that day the daily job pulls the lease balance (up to the limit) with
//    an off-session bank debit. Bank debits take a few days: the payment is
//    recorded when Stripe reports it succeeded, and the tenant and staff hear
//    when it fails. Two failures in a row pause autopay.
// 3. Tenants pause, restart or cancel any time; staff with Accounting access
//    see enrollments and attempts for their properties.

const { db } = require('../db');
const platform = require('./platform');
const notify = require('./notify');

const API = 'https://api.stripe.com/v1';
const MAX_FAILURES = 2;
const err = (status, message) => Object.assign(new Error(message), { status });
const usd = (c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c / 100);
const today = () => new Date().toISOString().slice(0, 10);
const accounting = () => require('./accounting');

// The HTTP client; tests swap it for a recorded one.
const adapter = { fetch: (...a) => fetch(...a) };

async function stripe(path, { method = 'POST', form = null, idempotencyKey = null, env = process.env } = {}) {
  const headers = { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await adapter.fetch(`${API}${path}`, { method, headers, body: form ? new URLSearchParams(form) : undefined, signal: AbortSignal.timeout(20000) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

const enabled = (env = process.env) => platform.stripeEnabled(env);
const getEnrollment = (id) => db.prepare('SELECT * FROM autopay_enrollments WHERE id = ?').get(id);
const liveFor = (leaseId, userId) => db.prepare("SELECT * FROM autopay_enrollments WHERE lease_id = ? AND user_id = ? AND status IN ('pending_setup', 'active', 'paused')").get(leaseId, userId);
const touch = (id, sets) => {
  const cols = Object.keys(sets);
  db.prepare(`UPDATE autopay_enrollments SET ${cols.map((c) => `${c} = ?, `).join('')}updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => sets[c]), id);
};
const touchAttempt = (id, sets) => {
  const cols = Object.keys(sets);
  db.prepare(`UPDATE autopay_attempts SET ${cols.map((c) => `${c} = ?, `).join('')}updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => sets[c]), id);
};

/** Is the user a resident on the lease? */
const onLease = (userId, leaseId) => Boolean(db.prepare(`SELECT 1 FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  JOIN leases l ON l.id = lr.lease_id WHERE lr.lease_id = ? AND r.user_id = ? AND l.status IN ('active', 'notice')`).get(leaseId, userId));
const leaseInfo = (leaseId) => db.prepare(`SELECT l.id, l.rent_cents, l.rent_due_day, u.unit_number, p.id AS property_id, p.name AS property_name
  FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(leaseId);
const staffIds = (pid) => db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(pid).map((r) => r.user_id);

/** The tenant's autopay for each of their leases (for the portal). */
function forResident(userId) {
  return db.prepare(`SELECT e.*, ${leaseCols} FROM autopay_enrollments e ${leaseJoin}
    WHERE e.user_id = ? AND e.status IN ('pending_setup', 'active', 'paused') ORDER BY e.id`).all(userId)
    .map((e) => ({ ...e, attempts: attemptsFor(e.id, 3) }));
}
const leaseCols = 'u.unit_number, p.name AS property_name, p.id AS property_id';
const leaseJoin = 'JOIN leases l ON l.id = e.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id';
const attemptsFor = (enrollmentId, limit = 12) => db.prepare('SELECT * FROM autopay_attempts WHERE enrollment_id = ? ORDER BY id DESC LIMIT ?').all(enrollmentId, limit);

/** Stripe customer for a user, created once. */
async function customerFor(user) {
  const row = db.prepare("SELECT customer_id FROM payment_customers WHERE user_id = ? AND provider = 'stripe'").get(user.id);
  if (row) return row.customer_id;
  const r = await stripe('/customers', { form: { email: user.email || '', name: user.display_name || '', 'metadata[user_id]': String(user.id) }, idempotencyKey: `customer-${user.id}` });
  if (!r.ok || !r.data.id) throw err(502, 'The payment provider could not be reached. Try again later.');
  db.prepare("INSERT OR IGNORE INTO payment_customers (user_id, provider, customer_id) VALUES (?, 'stripe', ?)").run(user.id, r.data.id);
  return r.data.id;
}

function parseSettings({ pay_day, max_amount }, lease) {
  const day = Number(pay_day);
  if (!Number.isInteger(day) || day < 1 || day > 28) throw err(400, 'Day: choose 1 to 28.');
  const max = Math.round(Number(String(max_amount ?? '').replace(/[$,\s]/g, '')) * 100);
  if (!Number.isSafeInteger(max) || max < 100) throw err(400, 'Limit: enter the most you allow in one payment, at least $1.00.');
  if (max > Math.max(lease.rent_cents * 3, 100000)) throw err(400, `Limit: at most ${usd(Math.max(lease.rent_cents * 3, 100000))} (three months of rent).`);
  return { pay_day: day, max_cents: max };
}

/** Starts setup: returns Stripe's page to save a bank account. */
async function startSetup(user, leaseId, input, { publicBaseUrl }) {
  if (!enabled()) throw err(503, 'Online payments are not set up yet.');
  if (!onLease(user.id, leaseId)) throw err(404, 'Not found.');
  const lease = leaseInfo(leaseId);
  const s = parseSettings(input, lease);
  let e = liveFor(leaseId, user.id);
  if (e && e.status !== 'pending_setup') throw err(400, 'Autopay is already set up for this lease. Change or cancel it below.');
  const customer = await customerFor(user);
  if (!e) {
    const { id } = db.prepare('INSERT INTO autopay_enrollments (lease_id, user_id, pay_day, max_cents) VALUES (?, ?, ?, ?) RETURNING id').get(leaseId, user.id, s.pay_day, s.max_cents);
    e = getEnrollment(id);
  } else touch(e.id, s);
  const r = await stripe('/checkout/sessions', {
    form: {
      mode: 'setup', currency: 'usd', customer, 'payment_method_types[0]': 'us_bank_account',
      'payment_method_options[us_bank_account][verification_method]': 'automatic',
      client_reference_id: `autopay-${e.id}`, 'metadata[autopay_enrollment_id]': String(e.id), 'metadata[lease_id]': String(leaseId),
      success_url: `${publicBaseUrl}/app/portal?autopay=saved#autopay`, cancel_url: `${publicBaseUrl}/app/portal?autopay=cancelled#autopay`,
    },
    idempotencyKey: `autopay-setup-${e.id}-${Date.now()}`,
  });
  if (!r.ok || !r.data.url) {
    console.error(`[autopay] setup page failed: HTTP ${r.status}`);
    throw err(502, 'The bank account page could not be opened. Try again later.');
  }
  touch(e.id, { setup_session_id: r.data.id });
  return r.data.url;
}

/** Stripe finished setup: fetch the saved account and switch autopay on. */
async function setupCompleted(session) {
  const e = db.prepare('SELECT * FROM autopay_enrollments WHERE setup_session_id = ?').get(session.id)
    || getEnrollment(Number(session.metadata?.autopay_enrollment_id) || -1);
  if (!e || e.status === 'cancelled') return { ignored: true };
  const siId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id;
  const r = await stripe(`/setup_intents/${encodeURIComponent(siId)}?expand[]=payment_method`, { method: 'GET' });
  const pm = r.data?.payment_method;
  if (!r.ok || !pm || !pm.id) { console.error(`[autopay] setup lookup failed: HTTP ${r.status}`); throw new Error('setup lookup failed'); }
  touch(e.id, { status: 'active', payment_method_id: pm.id, bank_name: String(pm.us_bank_account?.bank_name || 'Bank account').slice(0, 80), last4: String(pm.us_bank_account?.last4 || '').slice(0, 4), failures: 0, paused_reason: null });
  const l = leaseInfo(e.lease_id);
  notify.notify(e.user_id, { kind: 'autopay', title: 'Autopay is on', body: `We will pull what you owe (up to ${usd(e.max_cents)}) on day ${e.pay_day} of each month from ${pm.us_bank_account?.bank_name || 'your bank'} ····${pm.us_bank_account?.last4 || ''}.`, link: '/app/portal#autopay', dedupeKey: `autopay-on-${e.id}`, email: true });
  for (const uid of staffIds(l.property_id)) notify.notify(uid, { kind: 'autopay', title: `Autopay on: ${l.property_name} unit ${l.unit_number}`, link: '/app/autopay', dedupeKey: `autopay-on-staff-${e.id}-${uid}` });
  return { autopay: e.id };
}

/** Tenant changes: day and limit, pause, resume, cancel. */
function change(userId, enrollmentId, action, input = {}) {
  const e = getEnrollment(enrollmentId);
  if (!e || e.user_id !== userId || e.status === 'cancelled') throw err(404, 'Not found.');
  if (action === 'update') touch(e.id, parseSettings(input, leaseInfo(e.lease_id)));
  else if (action === 'pause') { if (e.status === 'active') touch(e.id, { status: 'paused', paused_reason: 'Paused by you' }); }
  else if (action === 'resume') {
    if (e.status !== 'paused') return;
    if (!e.payment_method_id) throw err(400, 'Save a bank account first.');
    touch(e.id, { status: 'active', paused_reason: null, failures: 0 });
  } else if (action === 'cancel') touch(e.id, { status: 'cancelled', cancelled_at: new Date().toISOString().slice(0, 19).replace('T', ' ') });
  else throw err(400, 'Unknown change.');
}

/** What autopay would pull today: the lease balance, up to the limit. */
function amountFor(e) {
  const bal = accounting().leaseBalance(e.lease_id);
  const inFlight = db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS c FROM autopay_attempts WHERE lease_id = ? AND status IN ('pending', 'processing')").get(e.lease_id).c;
  const owed = bal - inFlight;
  return { owed, amount: Math.max(0, Math.min(owed, e.max_cents)) };
}

/** Daily job: pull from every active enrollment whose day is today. */
async function run({ on = today() } = {}) {
  if (!enabled()) return 'off';
  const day = Number(on.slice(8, 10));
  const due = db.prepare("SELECT * FROM autopay_enrollments WHERE status = 'active' AND pay_day = ? AND payment_method_id IS NOT NULL").all(day);
  const out = { due: due.length, started: 0, skipped: 0, failed: 0 };
  for (const e of due) {
    let attemptId;
    try {
      ({ id: attemptId } = db.prepare('INSERT INTO autopay_attempts (enrollment_id, lease_id, run_on) VALUES (?, ?, ?) RETURNING id').get(e.id, e.lease_id, on));
    } catch { continue; } // already ran today
    const { owed, amount } = amountFor(e);
    if (amount < 100) { touchAttempt(attemptId, { status: 'skipped', note: owed <= 0 ? 'Nothing owed' : 'Less than $1.00 owed' }); out.skipped++; continue; }
    const customer = db.prepare("SELECT customer_id FROM payment_customers WHERE user_id = ? AND provider = 'stripe'").get(e.user_id)?.customer_id;
    const l = leaseInfo(e.lease_id);
    const r = await stripe('/payment_intents', {
      form: {
        amount: String(amount), currency: 'usd', customer: customer || '', payment_method: e.payment_method_id, 'payment_method_types[0]': 'us_bank_account',
        confirm: 'true', off_session: 'true', description: `Rent autopay, ${l.property_name} unit ${l.unit_number}`,
        'metadata[autopay_attempt_id]': String(attemptId), 'metadata[lease_id]': String(e.lease_id),
      },
      idempotencyKey: `autopay-attempt-${attemptId}`,
    }).catch((x) => ({ ok: false, status: 0, data: { error: { message: x.message } } }));
    const pi = r.data || {};
    if (r.ok && pi.id) {
      touchAttempt(attemptId, { amount_cents: amount, provider_intent_id: pi.id, status: 'processing', note: owed > amount ? `Limit reached: ${usd(owed - amount)} still owed` : null });
      out.started++;
      if (pi.status === 'succeeded') succeeded(pi);
      else if (owed > amount) notify.notify(e.user_id, { kind: 'autopay', title: `Autopay is pulling ${usd(amount)}; ${usd(owed - amount)} is over your limit`, body: 'Pay the rest in the portal, or raise your autopay limit.', link: '/app/portal#autopay', dedupeKey: `autopay-over-${attemptId}`, email: true });
    } else {
      touchAttempt(attemptId, { amount_cents: amount, status: 'failed', note: 'The payment provider refused the request' });
      console.error(`[autopay] debit request failed: HTTP ${r.status}`);
      failed(e, attemptId, 'The bank debit could not be started.');
      out.failed++;
    }
  }
  return out;
}

function failed(e, attemptId, reason) {
  const n = e.failures + 1;
  const pause = n >= MAX_FAILURES;
  touch(e.id, { failures: n, ...(pause ? { status: 'paused', paused_reason: `Paused after ${n} failed payments` } : {}) });
  const l = leaseInfo(e.lease_id);
  notify.notify(e.user_id, { kind: 'autopay_failed', title: 'Your autopay payment did not go through', body: `${reason} ${pause ? 'Autopay is paused until you restart it.' : 'Please pay in the portal.'}`, link: '/app/portal#autopay', dedupeKey: `autopay-failed-${attemptId}`, email: true });
  for (const uid of staffIds(l.property_id)) notify.notify(uid, { kind: 'autopay_failed', title: `Autopay failed: ${l.property_name} unit ${l.unit_number}`, body: reason, link: '/app/autopay', dedupeKey: `autopay-failed-staff-${attemptId}-${uid}` });
}

/** payment_intent.succeeded for an autopay attempt: record the payment once. */
function succeeded(pi) {
  const a = db.prepare('SELECT * FROM autopay_attempts WHERE provider_intent_id = ? OR id = ?').get(pi.id, Number(pi.metadata?.autopay_attempt_id) || -1);
  if (!a) return { ignored: true };
  if (a.payment_id) return { duplicate: true };
  if (pi.amount !== a.amount_cents) return { mismatch: true };
  const acc = accounting();
  return acc.tx(() => {
    const { id } = db.prepare(`INSERT INTO payments (lease_id, amount_cents, method, status, received_on, reference, memo, provider, provider_payment_id, created_by)
      VALUES (?, ?, 'ach', 'succeeded', date('now'), ?, 'Autopay', 'stripe', ?, ?) RETURNING id`)
      .get(a.lease_id, a.amount_cents, String(pi.id).slice(0, 120), pi.id, getEnrollment(a.enrollment_id).user_id);
    touchAttempt(a.id, { status: 'succeeded', payment_id: id, provider_intent_id: pi.id });
    touch(a.enrollment_id, { failures: 0 });
    acc.syncPayment(id, null);
    notify.notify(getEnrollment(a.enrollment_id).user_id, { kind: 'autopay', title: `Autopay payment of ${usd(a.amount_cents)} received`, link: '/app/portal', dedupeKey: `autopay-ok-${a.id}` });
    return { payment_id: id };
  });
}

/** payment_intent.payment_failed for an autopay attempt. */
function paymentFailed(pi) {
  const a = db.prepare('SELECT * FROM autopay_attempts WHERE provider_intent_id = ?').get(pi.id);
  if (!a || a.status === 'failed' || a.status === 'succeeded') return { ignored: true };
  const reason = String(pi.last_payment_error?.message || 'The bank declined the debit.').slice(0, 200);
  touchAttempt(a.id, { status: 'failed', note: reason });
  failed(getEnrollment(a.enrollment_id), a.id, reason);
  return { failed: a.id };
}

/** Webhook events this adapter handles; null when the event is not about autopay. */
async function handleEvent(event) {
  const o = event.data?.object || {};
  if (event.type === 'checkout.session.completed' && o.mode === 'setup' && o.metadata?.autopay_enrollment_id) return setupCompleted(o);
  if (event.type === 'payment_intent.succeeded' && o.metadata?.autopay_attempt_id) return succeeded(o);
  if (event.type === 'payment_intent.payment_failed' && o.metadata?.autopay_attempt_id) return paymentFailed(o);
  return null;
}

/** Staff view: enrollments and recent attempts for the properties they can see. */
function register(propertyIds) {
  if (!propertyIds.length) return { enrollments: [], attempts: [] };
  const ph = propertyIds.map(() => '?').join(',');
  const enrollments = db.prepare(`SELECT e.*, ${leaseCols}, us.display_name AS tenant FROM autopay_enrollments e ${leaseJoin} JOIN users us ON us.id = e.user_id
    WHERE p.id IN (${ph}) AND e.status != 'cancelled' ORDER BY p.name, u.unit_number`).all(...propertyIds);
  const attempts = db.prepare(`SELECT a.*, ${leaseCols} FROM autopay_attempts a JOIN autopay_enrollments e ON e.id = a.enrollment_id ${leaseJoin}
    WHERE p.id IN (${ph}) ORDER BY a.id DESC LIMIT 50`).all(...propertyIds);
  return { enrollments, attempts };
}

module.exports = { adapter, enabled, MAX_FAILURES, forResident, startSetup, setupCompleted, change, amountFor, run, succeeded, paymentFailed, handleEvent, register, getEnrollment, onLease };
