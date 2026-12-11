'use strict';
// Change history (the audit log) for admins: every create, change and delete
// on audited records, who made it, from which IP, and what changed. Rows come
// from audit_log, which SQLite triggers fill and which cannot be edited
// (lib/audit). Filters: record type, person, action, dates, record id, text.

const { db } = require('../db');
const R = require('./resources');
const nav = require('./nav');
const { verifyAuditChain } = require('./audit');

const PER_PAGE = 50;
const CSV_MAX = 10000;
const ACTIONS = ['create', 'update', 'delete'];
const ACTION_LABEL = { create: 'Added', update: 'Changed', delete: 'Deleted' };
// Bookkeeping columns that change on every save and say nothing.
const SKIP = new Set(['updated_at', 'search_text']);
// Never show values of fields that could hold secrets.
const SECRET = /(password|secret|token|hash|api_key|private)/i;

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const canView = (ax) => Boolean(ax && ax.isAdmin);

/** Table name to { label, href(id) } using the plain page names where a record list exists. */
function typeInfo(table) {
  const def = Object.values(R.RESOURCES).find((d) => d.table === table);
  if (def) {
    const one = nav.plainOne(def.name) || String(def.label || table).replace(/ies$/, 'y').replace(/s$/, '');
    return { label: one.charAt(0).toUpperCase() + one.slice(1), href: (id) => `/app/${def.name}/${id}` };
  }
  const words = table.replace(/_/g, ' ');
  return { label: words.charAt(0).toUpperCase() + words.slice(1), href: null };
}

function types() {
  return db.prepare('SELECT entity_type AS t, COUNT(*) AS n FROM audit_log GROUP BY entity_type ORDER BY entity_type').all()
    .map((r) => ({ value: r.t, label: typeInfo(r.t).label, n: r.n }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
const people = () => db.prepare(`SELECT DISTINCT u.id, u.display_name, u.email FROM audit_log a JOIN users u ON u.id = a.actor_user_id
  ORDER BY u.display_name COLLATE NOCASE`).all();

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
/** Clean filters from a query string. */
function filters(q = {}) {
  const typeList = new Set(types().map((t) => t.value));
  return {
    type: typeList.has(q.type) ? q.type : '',
    actor: q.actor === 'system' ? 'system' : /^\d{1,12}$/.test(String(q.actor || '')) ? Number(q.actor) : '',
    action: ACTIONS.includes(q.action) ? q.action : '',
    from: isDate(q.from) ? q.from : '',
    to: isDate(q.to) ? q.to : '',
    id: /^[\w-]{1,40}$/.test(String(q.id || '')) ? String(q.id) : '',
    q: String(q.q || '').trim().slice(0, 80),
    page: Math.max(1, Math.min(10000, Number.parseInt(q.page, 10) || 1)),
  };
}

function where(f) {
  const w = []; const p = [];
  if (f.type) { w.push('a.entity_type = ?'); p.push(f.type); }
  if (f.actor === 'system') w.push('a.actor_user_id IS NULL');
  else if (f.actor) { w.push('a.actor_user_id = ?'); p.push(f.actor); }
  if (f.action) { w.push('a.action = ?'); p.push(f.action); }
  if (f.from) { w.push('a.at >= ?'); p.push(f.from); }
  if (f.to) { w.push('a.at < ?'); p.push(`${f.to}T99`); }
  if (f.id) { w.push('a.entity_id = ?'); p.push(f.id); }
  if (f.q) { w.push("(COALESCE(a.before_json, '') || COALESCE(a.after_json, '')) LIKE ? ESCAPE '\\'"); p.push(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', params: p };
}

const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const show = (k, v) => {
  if (SECRET.test(k)) return '(hidden)';
  if (v === null || v === undefined || v === '') return '—';
  if (/_cents$/.test(k) && Number.isFinite(v)) return money.format(v / 100);
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.length > 140 ? `${s.slice(0, 137)}…` : s;
};
const fieldLabel = (k) => { const w = k.replace(/_cents$/, '').replace(/_id$/, '').replace(/_/g, ' ').replace(/line(\d)/, 'line $1'); return w.charAt(0).toUpperCase() + w.slice(1); };

/** What changed: [{ field, before, after }]. For adds and deletes, the record's main fields. */
function changes(row) {
  const b = parse(row.before_json) || {};
  const a = parse(row.after_json) || {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !SKIP.has(k));
  if (row.action === 'update') {
    return keys.filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k]))
      .map((k) => ({ field: fieldLabel(k), before: show(k, b[k]), after: show(k, a[k]) }));
  }
  const src = row.action === 'create' ? a : b;
  return keys.filter((k) => k !== 'id' && !['created_at', 'created_by'].includes(k) && src[k] !== null && src[k] !== '')
    .slice(0, 8).map((k) => ({ field: fieldLabel(k), before: row.action === 'delete' ? show(k, src[k]) : null, after: row.action === 'create' ? show(k, src[k]) : null }));
}

function decorate(r) {
  const t = typeInfo(r.entity_type);
  const after = parse(r.after_json) || parse(r.before_json) || {};
  const name = after.name || after.title || after.description || after.unit_number || after.memo || after.email || null;
  return {
    id: r.id, at: r.at, action: r.action, action_label: ACTION_LABEL[r.action], ip: r.ip,
    actor: r.actor_user_id ? (r.actor_name || r.actor_email || `User #${r.actor_user_id}`) : 'System (automatic)',
    actor_id: r.actor_user_id, type: r.entity_type, type_label: t.label, entity_id: r.entity_id,
    name: name ? show('name', name) : null,
    href: t.href && r.action !== 'delete' ? t.href(r.entity_id) : null,
    changes: changes(r),
  };
}

const SELECT = `SELECT a.*, u.display_name AS actor_name, u.email AS actor_email FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id`;

function search(f) {
  const w = where(f);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM audit_log a ${w.sql}`).get(...w.params).n;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const page = Math.min(f.page, pages);
  const rows = db.prepare(`${SELECT} ${w.sql} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...w.params, PER_PAGE, (page - 1) * PER_PAGE).map(decorate);
  return { rows, total, page, pages };
}

function csv(f) {
  const w = where(f);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const out = [['When (UTC)', 'Who', 'Action', 'Record type', 'Record id', 'Name', 'What changed', 'IP']];
  for (const r of db.prepare(`${SELECT} ${w.sql} ORDER BY a.id DESC LIMIT ${CSV_MAX}`).all(...w.params).map(decorate)) {
    const what = r.changes.map((c) => (r.action === 'update' ? `${c.field}: ${c.before} → ${c.after}` : `${c.field}: ${c.after ?? c.before}`)).join('; ');
    out.push([r.at, r.actor, r.action_label, r.type_label, r.entity_id, r.name || '', what, r.ip || '']);
  }
  return out.map((r) => r.map(cell).join(',')).join('\r\n');
}

/** Recomputes the tamper-evident hash chain. */
const verify = () => verifyAuditChain(db);

module.exports = { PER_PAGE, CSV_MAX, ACTIONS, ACTION_LABEL, canView, typeInfo, types, people, filters, search, csv, changes, verify };
