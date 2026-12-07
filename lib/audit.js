'use strict';
// Audit trail.
//
// Every INSERT, UPDATE and DELETE on audited tables (financial, lease and
// listing records) is written to audit_log by SQLite triggers, so no code path
// can change those records without leaving a trace. The triggers ask the app
// "who is doing this?" through SQL functions that read the current request's
// context (AsyncLocalStorage), which stays correct across awaits and
// concurrent requests.
//
// audit_log is append-only (triggers reject UPDATE and DELETE), and each row
// carries a SHA-256 hash chained to the previous row, so tampering with the
// file directly is detectable with verifyAuditChain().

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const context = new AsyncLocalStorage();

/** Run fn with an audit context: { userId, ip, requestId }. */
function runWithContext(ctx, fn) {
  return context.run(ctx, fn);
}

const current = () => context.getStore() || {};

function hashRow(prevHash, fields) {
  return crypto.createHash('sha256').update(JSON.stringify([prevHash || '', ...fields])).digest('hex');
}

function registerAuditFunctions(db) {
  const opts = { deterministic: false };
  db.function('audit_actor', opts, () => (Number.isInteger(current().userId) ? current().userId : null));
  db.function('audit_ip', opts, () => (current().ip ? String(current().ip).slice(0, 64) : null));
  db.function('audit_request_id', opts, () => (current().requestId ? String(current().requestId) : null));
  db.function('audit_hash', { ...opts, varargs: true }, (prev, ...fields) => hashRow(prev, fields));
}

// Columns hashed into the chain, in this order.
const HASHED = ['at', 'actor_user_id', 'action', 'entity_type', 'entity_id', 'before_json', 'after_json'];

/**
 * (Re)creates the audit triggers for a table from its current columns. Call
 * again from any later migration that adds columns to an audited table.
 */
function createAuditTriggers(db, table) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.length === 0) throw new Error(`no such table: ${table}`);
  const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const json = (row) => `json_object(${cols.map((c) => `'${c.name}', ${row}.${c.name}`).join(', ')})`;
  const id = (row) => pk.map((k) => `${row}.${k}`).join(" || ':' || ");

  const insertSql = (action, row, before, after) => `
    INSERT INTO audit_log (at, actor_user_id, ip, request_id, action, entity_type, entity_id, before_json, after_json, prev_hash, hash)
    SELECT v.at, audit_actor(), audit_ip(), audit_request_id(), '${action}', '${table}', v.entity_id, v.before_json, v.after_json, v.prev_hash,
           audit_hash(v.prev_hash, v.at, audit_actor(), '${action}', '${table}', v.entity_id, v.before_json, v.after_json)
    FROM (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at, CAST(${id(row)} AS TEXT) AS entity_id,
                 ${before} AS before_json, ${after} AS after_json,
                 (SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1) AS prev_hash) v;`;

  for (const op of ['insert', 'update', 'delete']) db.exec(`DROP TRIGGER IF EXISTS audit_${table}_${op}`);
  db.exec(`
    CREATE TRIGGER audit_${table}_insert AFTER INSERT ON ${table}
    BEGIN ${insertSql('create', 'NEW', 'NULL', json('NEW'))} END;

    CREATE TRIGGER audit_${table}_update AFTER UPDATE ON ${table}
    WHEN ${json('OLD')} IS NOT ${json('NEW')}
    BEGIN ${insertSql('update', 'NEW', json('OLD'), json('NEW'))} END;

    CREATE TRIGGER audit_${table}_delete AFTER DELETE ON ${table}
    BEGIN ${insertSql('delete', 'OLD', json('OLD'), 'NULL')} END;
  `);
}

/** Returns { ok, checked, brokenAt } after re-computing the hash chain. */
function verifyAuditChain(db) {
  let prev = null;
  let checked = 0;
  for (const row of db.prepare('SELECT * FROM audit_log ORDER BY id').iterate()) {
    const expected = hashRow(prev, HASHED.map((k) => row[k]));
    if (row.prev_hash !== prev || row.hash !== expected) return { ok: false, checked, brokenAt: row.id };
    prev = row.hash;
    checked += 1;
  }
  return { ok: true, checked, brokenAt: null };
}

module.exports = { runWithContext, registerAuditFunctions, createAuditTriggers, verifyAuditChain, currentContext: current };
