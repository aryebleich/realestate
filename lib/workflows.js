'use strict';
// Workflow rules: "when <event> [and condition] then <action>".
//   require_approval  creates an approval for a role (bills wait for it)
//   notify            notifies the property's managers, owners or admins
//   create_task       creates a task for the property's managers
// emit() also queues outgoing webhooks for integrations.

const crypto = require('node:crypto');
const { db } = require('../db');

const OPS = ['=', '!=', '>', '>=', '<', '<=', 'contains'];

function parse(json) {
  try { const v = JSON.parse(json || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return null; }
}

/** Validation for the rule form: JSON must parse and use known operators. */
function validateRule(d) {
  const errs = [];
  const c = parse(d.condition_json);
  const a = parse(d.action_json);
  if (c === null) errs.push('only if: must be valid JSON.');
  else if (c.field !== undefined && (!/^[a-z_]{1,40}$/.test(c.field) || !OPS.includes(c.op || '='))) errs.push(`only if: use {"field": "name", "op": one of ${OPS.join(' ')}, "value": …}.`);
  if (a === null) errs.push('action settings: must be valid JSON.');
  else if (a.role && !['admin', 'owner', 'property_manager'].includes(a.role)) errs.push('action settings: role must be admin, owner or property_manager.');
  return errs;
}

function matches(cond, entity) {
  if (!cond || cond.field === undefined) return true;
  const v = entity?.[cond.field];
  const w = cond.value;
  switch (cond.op || '=') {
    case '=': return v == w; // eslint-disable-line eqeqeq
    case '!=': return v != w; // eslint-disable-line eqeqeq
    case '>': return Number(v) > Number(w);
    case '>=': return Number(v) >= Number(w);
    case '<': return Number(v) < Number(w);
    case '<=': return Number(v) <= Number(w);
    case 'contains': return String(v ?? '').toLowerCase().includes(String(w).toLowerCase());
    default: return false;
  }
}

/** Users who hold a role for a property. */
function usersFor(role, propertyId) {
  if (role === 'admin') return db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
  if (role === 'owner') {
    return db.prepare('SELECT DISTINCT o.user_id AS id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = ? AND o.user_id IS NOT NULL').all(propertyId).map((r) => r.id);
  }
  const managers = db.prepare('SELECT user_id AS id FROM property_staff WHERE property_id = ?').all(propertyId).map((r) => r.id);
  return managers.length ? managers : usersFor('admin');
}

const LINKS = { bill: (id) => `/app/bills/${id}`, work_order: (id) => `/app/work_orders/${id}`, application: (id) => `/app/leasing/applications/${id}`, payment: (id) => `/app/payments/${id}`, prospect: (id) => `/app/prospects/${id}`, lease: (id) => `/app/leases/${id}`, charge: (id) => `/app/charges/${id}` };

/**
 * Runs the active rules for an event. Returns what was created so callers can
 * act on it (a bill with an approval waits for it).
 */
function fire(event, { entityType, entity, propertyId = null, ax = null }) {
  const notify = require('./notify');
  const rules = db.prepare('SELECT * FROM workflow_rules WHERE active = 1 AND event = ? AND (property_id IS NULL OR property_id = ?) ORDER BY id').all(event, propertyId);
  const out = { approvals: [], tasks: [], notified: 0 };
  const link = LINKS[entityType] ? LINKS[entityType](entity.id) : '';
  for (const rule of rules) {
    if (!matches(parse(rule.condition_json), entity)) continue;
    const a = parse(rule.action_json) || {};
    if (rule.action === 'require_approval') {
      const { id } = db.prepare(`INSERT INTO approvals (entity_type, entity_id, property_id, rule_id, approver_role, reason) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`)
        .get(entityType, entity.id, propertyId, rule.id, a.role || 'admin', rule.name);
      out.approvals.push(id);
      for (const uid of usersFor(a.role || 'admin', propertyId)) {
        if (uid === ax?.userId && a.role !== 'admin') continue;
        notify.notify(uid, { kind: 'approval', title: `Approval needed: ${rule.name}`, link: '/app/approvals', dedupeKey: `approval:${id}` });
      }
    } else if (rule.action === 'notify') {
      for (const uid of usersFor(a.role || 'property_manager', propertyId)) {
        notify.notify(uid, { kind: event, title: a.title || rule.name, body: entity.title || entity.description || '', link, dedupeKey: `rule:${rule.id}:${entityType}:${entity.id}` });
        out.notified++;
      }
    } else if (rule.action === 'create_task') {
      const due = new Date(Date.now() + (Number(a.due_days) || 1) * 86400000).toISOString().slice(0, 10);
      const assignee = usersFor('property_manager', propertyId)[0] ?? null;
      const { id } = db.prepare('INSERT INTO tasks (title, detail, property_id, entity_type, entity_id, assigned_to, due_on) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
        .get(a.title || rule.name, link ? `Open: ${link}` : '', propertyId, entityType, entity.id, assignee, due);
      out.tasks.push(id);
      if (assignee) notify.notify(assignee, { kind: 'task', title: `New task: ${a.title || rule.name}`, link: `/app/tasks/${id}`, dedupeKey: `task:${id}` });
    }
  }
  emit(event, { [entityType]: publicView(entity) });
  return out;
}

/** Strips fields that never leave the system (tokens, hashes, raw screening data). */
function publicView(row) {
  if (!row) return row;
  const copy = { ...row };
  for (const k of Object.keys(copy)) if (/token|hash|secret|screening_json|details_json|consent_ip/.test(k)) delete copy[k];
  return copy;
}

/** Decides an approval; for bills an approval releases (or returns) the bill. */
function decide(approvalId, ax, approve, note = '') {
  const a = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
  if (!a || a.status !== 'pending') return null;
  if (!canDecide(ax, a)) throw Object.assign(new Error('This approval is for another role.'), { status: 403 });
  const accounting = require('./accounting');
  accounting.tx(() => {
    db.prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = datetime('now'), note = ? WHERE id = ?")
      .run(approve ? 'approved' : 'rejected', ax.userId, String(note).slice(0, 500), a.id);
    if (a.entity_type === 'bill') {
      const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE entity_type = 'bill' AND entity_id = ? AND status = 'pending'").get(a.entity_id).n;
      const bill = accounting.getBill(a.entity_id);
      if (!approve && bill.status === 'pending_approval') accounting.rejectBill(a.entity_id, ax);
      else if (approve && pending === 0 && bill.status === 'pending_approval') accounting.approveBill(a.entity_id, ax);
    }
  });
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(a.id);
}

function canDecide(ax, a) {
  if (ax.isAdmin) return true;
  if (a.approver_role === 'admin') return false;
  if (a.approver_role === 'property_manager') return Boolean(db.prepare('SELECT 1 FROM property_staff WHERE user_id = ? AND property_id = ?').get(ax.userId, a.property_id));
  if (a.approver_role === 'owner') return usersFor('owner', a.property_id).includes(ax.userId);
  return false;
}

function pendingFor(ax) {
  return db.prepare(`SELECT a.*, p.name AS property_name FROM approvals a LEFT JOIN properties p ON p.id = a.property_id WHERE a.status = 'pending' ORDER BY a.id DESC LIMIT 200`)
    .all().filter((a) => canDecide(ax, a));
}

// ---------------------------------------------------------------------------
// Outgoing webhooks (signed with HMAC-SHA256, retried with backoff)
// ---------------------------------------------------------------------------
function emit(event, data) {
  const subs = db.prepare('SELECT * FROM webhook_subscriptions WHERE active = 1').all()
    .filter((s) => s.events === '*' || s.events.split(',').map((x) => x.trim()).includes(event));
  if (!subs.length) return;
  const payload = JSON.stringify({ id: crypto.randomUUID(), event, created_at: new Date().toISOString(), data });
  const ins = db.prepare('INSERT INTO webhook_deliveries (subscription_id, event, payload_json) VALUES (?, ?, ?)');
  for (const s of subs) ins.run(s.id, event, payload);
}

const sign = (secret, body, ts) => crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

async function deliverWebhooks({ fetchImpl = fetch, limit = 20 } = {}) {
  const due = db.prepare(`SELECT d.*, s.url, s.secret FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id = d.subscription_id
    WHERE d.status = 'pending' AND d.next_attempt_at <= datetime('now') AND s.active = 1 ORDER BY d.id LIMIT ?`).all(limit);
  let sent = 0;
  for (const d of due) {
    const ts = Math.floor(Date.now() / 1000);
    let code = null;
    try {
      const res = await fetchImpl(d.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', 'x-webhook-event': d.event, 'x-webhook-timestamp': String(ts), 'x-webhook-signature': `sha256=${sign(d.secret, d.payload_json, ts)}` },
        body: d.payload_json,
      });
      code = res.status;
    } catch { code = 0; }
    const ok = code >= 200 && code < 300;
    const attempts = d.attempts + 1;
    const status = ok ? 'sent' : attempts >= 8 ? 'failed' : 'pending';
    const delayMin = Math.min(2 ** attempts, 720);
    db.prepare(`UPDATE webhook_deliveries SET status = ?, attempts = ?, response_code = ?, next_attempt_at = datetime('now', ?) WHERE id = ?`)
      .run(status, attempts, code, `+${delayMin} minutes`, d.id);
    db.prepare('UPDATE webhook_subscriptions SET last_status = ?, failures = CASE WHEN ? THEN 0 ELSE failures + 1 END WHERE id = ?').run(String(code), ok ? 1 : 0, d.subscription_id);
    if (ok) sent++;
  }
  return sent;
}

module.exports = { fire, emit, decide, canDecide, pendingFor, validateRule, matches, usersFor, deliverWebhooks, sign, publicView };
