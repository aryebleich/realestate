'use strict';
// Background jobs inside the app process. Daily jobs run once per UTC day
// (recorded in job_runs, so a restart does not repeat them); frequent jobs run
// every few minutes. Logs show counts only.

const { db } = require('../db');

const today = () => new Date().toISOString().slice(0, 10);
const log = (msg) => console.log(`[jobs] ${msg}`);

async function runJob(name, fn) {
  const { id } = db.prepare("INSERT INTO job_runs (job, started_at) VALUES (?, datetime('now')) RETURNING id").get(name);
  try {
    const detail = await fn();
    db.prepare("UPDATE job_runs SET status = 'ok', finished_at = datetime('now'), detail = ? WHERE id = ?").run(String(JSON.stringify(detail ?? '')).slice(0, 500), id);
    return detail;
  } catch (err) {
    db.prepare("UPDATE job_runs SET status = 'failed', finished_at = datetime('now'), detail = ? WHERE id = ?").run(String(err.message).slice(0, 300), id);
    console.error(`[jobs] ${name} failed: ${err.message}`);
    return null;
  }
}

const ranToday = (name) => Boolean(db.prepare("SELECT 1 FROM job_runs WHERE job = ? AND status = 'ok' AND substr(started_at, 1, 10) = ?").get(name, today()));

/** Rent reminders: 3 days before rent is due, and once when a balance is past due. */
function rentReminders() {
  const notify = require('./notify');
  const accounting = require('./accounting');
  let sent = 0;
  const upcoming = db.prepare(`SELECT c.*, r.user_id, r.email, r.first_name FROM charges c JOIN lease_residents lr ON lr.lease_id = c.lease_id AND lr.role IN ('primary', 'co_tenant')
    JOIN residents r ON r.id = lr.resident_id WHERE c.kind = 'rent' AND c.status = 'open' AND c.due_date = date('now', '+3 days')`).all();
  for (const c of upcoming) {
    if (c.user_id) { if (notify.notify(c.user_id, { kind: 'rent_reminder', title: `Rent of $${(c.amount_cents / 100).toFixed(2)} is due ${c.due_date}`, link: '/app/portal', dedupeKey: `remind:${c.id}`, email: true })) sent++; }
    else if (c.email && require('./mailer').queue({ to: c.email, kind: 'rent_reminder', subject: `Rent is due ${c.due_date}`, body: `Hi ${c.first_name},\n\nA friendly reminder that rent of $${(c.amount_cents / 100).toFixed(2)} is due on ${c.due_date}.` })) sent++;
  }
  const late = db.prepare(`SELECT DISTINCT c.lease_id, r.user_id FROM charges c JOIN lease_residents lr ON lr.lease_id = c.lease_id AND lr.role IN ('primary', 'co_tenant')
    JOIN residents r ON r.id = lr.resident_id WHERE c.status = 'open' AND c.due_date < date('now') AND r.user_id IS NOT NULL`).all();
  for (const l of late) {
    const bal = accounting.leaseBalance(l.lease_id);
    if (bal <= 0) continue;
    if (notify.notify(l.user_id, { kind: 'past_due', title: `Your balance of $${(bal / 100).toFixed(2)} is past due`, body: 'Pay in the resident portal, or reply to set up a payment plan.', link: '/app/portal', dedupeKey: `pastdue:${l.lease_id}:${today().slice(0, 7)}`, email: true })) sent++;
  }
  return sent;
}

/** Leases ending in 90/60 days: a task for the managers to send a renewal offer. */
function renewalTasks() {
  let n = 0;
  const leases = db.prepare(`SELECT l.id, l.end_date, u.property_id, u.unit_number FROM leases l JOIN units u ON u.id = l.unit_id
    WHERE l.status = 'active' AND l.end_date IN (date('now', '+90 days'), date('now', '+60 days'))`).all();
  for (const l of leases) {
    if (db.prepare("SELECT 1 FROM tasks WHERE entity_type = 'lease' AND entity_id = ? AND title LIKE 'Renewal%' AND status = 'open'").get(l.id)) continue;
    const mgr = db.prepare('SELECT user_id FROM property_staff WHERE property_id = ? ORDER BY user_id LIMIT 1').get(l.property_id)?.user_id ?? null;
    db.prepare("INSERT INTO tasks (title, detail, property_id, entity_type, entity_id, assigned_to, due_on) VALUES (?, ?, ?, 'lease', ?, ?, date('now', '+14 days'))")
      .run(`Renewal offer: unit ${l.unit_number}`, `Lease #${l.id} ends ${l.end_date}. Open: /app/leases/${l.id}`, l.property_id, l.id, mgr);
    n++;
  }
  return n;
}

async function daily({ force = false } = {}) {
  const accounting = require('./accounting');
  const out = {};
  const once = async (name, fn) => { if (force || !ranToday(name)) out[name] = await runJob(name, fn); };
  await once('lease_terms', () => require('./commercial').daily());
  await once('post_rent', () => accounting.postRentCharges());
  await once('late_fees', () => accounting.applyLateFees());
  await once('rent_reminders', rentReminders);
  await once('renewal_tasks', renewalTasks);
  await once('renewal_expiry', () => require('./renewals').expire());
  await once('preventive_maintenance', () => require('./maintenance').runPm());
  await once('insights_scan', () => require('./insights').scan());
  await once('scheduled_reports', () => require('./reports').sendScheduled(require('./resources')));
  await once('autopay', () => require('./autopay').run());
  await once('bank_feeds', () => require('./bankfeed').daily());
  await once('accounting_sync', async () => ({ qbo: await require('./qbo').daily(), xero: await require('./xero').daily() }));
  await once('mail_tracking', () => require('./mail').daily());
  await once('entity_reports', () => require('./entities').remindReports());
  await once('loan_maturity', () => require('./loans').remindMaturities());
  await once('tax_insurance', () => require('./property-costs').remind());
  await once('import_cleanup', () => require('./csv-import').purge());
  await once('my_event_reminders', () => require('./my-events').remind());
  await once('backup', () => require('./backup').daily());
  if (today().endsWith('-01')) await once('backup_restore_test', () => require('./backup').restoreTest());
  return out;
}

async function frequent() {
  await require('./workflows').deliverWebhooks().catch(() => 0);
  if (process.env.SMTP_URL) await require('./notify').sendOutbox().catch((e) => console.error(`[jobs] email: ${e.message}`));
  await require('./sms').sendOutbox().catch((e) => console.error(`[jobs] sms: ${e.message}`));
  try { require('./sla').alerts(); } catch (e) { console.error(`[jobs] sla: ${e.message}`); }
}

let timers = [];
function start() {
  if (timers.length || process.env.JOBS === 'off') return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await frequent(); await daily(); } finally { busy = false; }
  };
  timers.push(setInterval(tick, 5 * 60 * 1000), setTimeout(tick, 15000));
  timers.forEach((t) => t.unref());
  log('scheduler on (daily: rent, late fees, reminders, renewals, PM, insights, reports, autopay, bank feeds, backup; every 5 min: webhooks, email, texts, repair time targets)');
}

const recent = (limit = 40) => db.prepare('SELECT * FROM job_runs ORDER BY id DESC LIMIT ?').all(limit);

module.exports = { daily, frequent, start, runJob, rentReminders, renewalTasks, recent };
