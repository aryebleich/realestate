'use strict';
// Chart of accounts: who may change it, the numbering and sub-account rules,
// when an account may be turned off or deleted, balances rolled up to parent
// accounts, and CSV export and import. Accounts are shared by every property,
// so only admins and accounting staff with edit access to all properties
// change them. Built-in (system) accounts can be renamed and renumbered but
// never turned off or deleted, because the ledger posts to them.

const { db } = require('../db');

const TYPES = ['asset', 'liability', 'equity', 'income', 'expense'];
const TYPE_LABEL = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', income: 'Income', expense: 'Expenses' };
/** The first digit each type's codes start with. */
const CODE_DIGITS = { asset: '1', liability: '2', equity: '3', income: '4', expense: '56789' };
const MAX_DEPTH = 3;

const canManage = (ax) => Boolean(ax && (ax.isAdmin || (ax.staff && ax.staff.allProperties && ax.level('accounting') === 'edit')));
const canView = (ax) => Boolean(ax && (ax.isAdmin || (ax.staff && ['view', 'edit'].includes(ax.level('accounting')))));

const byId = (id) => db.prepare('SELECT * FROM gl_accounts WHERE id = ?').get(id);
const depthOf = (id) => { let d = 0; let cur = id ? byId(id) : null; while (cur) { d += 1; cur = cur.parent_id ? byId(cur.parent_id) : null; if (d > 20) break; } return d; };
const balanceOf = (id) => db.prepare('SELECT COALESCE(SUM(debit_cents - credit_cents), 0) AS s FROM journal_lines WHERE account_id = ?').get(id).s;

/** Why an account cannot be turned off, or null. */
function deactivateBlocker(row) {
  if (row.system_key) return 'it is a built-in account the ledger posts to';
  if (balanceOf(row.id) !== 0) return 'it still has a balance; move the balance with a journal entry first';
  if (db.prepare('SELECT 1 FROM bank_accounts WHERE gl_account_id = ?').get(row.id)) return 'a bank account is linked to it';
  if (db.prepare('SELECT 1 FROM gl_accounts WHERE parent_id = ? AND active = 1').get(row.id)) return 'it has active sub-accounts';
  return null;
}

/** Why an account cannot be deleted, or null (only never-used accounts can). */
function deleteBlocker(row) {
  if (row.system_key) return 'it is a built-in account the ledger posts to';
  if (db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ? LIMIT 1').get(row.id)) return 'it has ledger activity; turn it off instead';
  if (db.prepare('SELECT 1 FROM gl_accounts WHERE parent_id = ?').get(row.id)) return 'it has sub-accounts';
  for (const [table, col, what] of [['bank_accounts', 'gl_account_id', 'a bank account'], ['bills', 'account_id', 'a bill'], ['budgets', 'account_id', 'a budget line']]) {
    const has = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col);
    if (has && db.prepare(`SELECT 1 FROM ${table} WHERE ${col} = ? LIMIT 1`).get(row.id)) return `${what} uses it; turn it off instead`;
  }
  return null;
}

/** Validation errors for an account as it would be saved (row: the stored account, or null when new). */
function rules(d, row) {
  const errs = [];
  const type = d.type || row?.type;
  const code = String(d.code ?? row?.code ?? '');
  if ((!row || String(row.code) !== code) && type && /^\d+$/.test(code) && !CODE_DIGITS[type].includes(code[0])) {
    errs.push(`code: ${type} account codes start with ${CODE_DIGITS[type].length > 1 ? '5 to 9' : CODE_DIGITS[type]}.`);
  }
  const pid = d.parent_id === '' ? null : d.parent_id;
  if (pid) {
    const parent = byId(pid);
    if (!parent) errs.push('parent account: not found.');
    else {
      if (parent.type !== type) errs.push('parent account: must be the same type.');
      if (!parent.active) errs.push('parent account: is turned off.');
      if (row) {
        for (let cur = parent, n = 0; cur && n < 20; cur = cur.parent_id ? byId(cur.parent_id) : null, n += 1) {
          if (cur.id === row.id) { errs.push('parent account: cannot be the account itself or one of its sub-accounts.'); break; }
        }
      }
      const below = row ? subtreeDepth(row.id) : 1;
      if (depthOf(parent.id) + below > MAX_DEPTH) errs.push(`parent account: accounts nest at most ${MAX_DEPTH} levels deep.`);
    }
  }
  if (row && row.active && (d.active === 0 || d.active === '0' || d.active === false)) {
    const why = deactivateBlocker(row);
    if (why) errs.push(`active: cannot turn this account off because ${why}.`);
  }
  return errs;
}
function subtreeDepth(id) {
  const kids = db.prepare('SELECT id FROM gl_accounts WHERE parent_id = ?').all(id);
  return 1 + (kids.length ? Math.max(...kids.map((k) => subtreeDepth(k.id))) : 0);
}

/** Every account (or active ones only), in tree order with depth, own and rolled-up balances. */
function tree({ propertyIds = null, includeInactive = true, asOf = null } = {}) {
  const accounts = db.prepare(`SELECT * FROM gl_accounts ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY code`).all();
  const where = []; const params = [];
  if (propertyIds) { where.push(`l.property_id IN (${propertyIds.map(() => '?').join(',') || 'NULL'})`); params.push(...propertyIds); }
  if (asOf) { where.push('e.entry_date <= ?'); params.push(asOf); }
  const sums = new Map(db.prepare(`SELECT l.account_id, SUM(l.debit_cents - l.credit_cents) AS s, COUNT(*) AS n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY l.account_id`).all(...params).map((r) => [r.account_id, r]));
  const sign = (a) => (['asset', 'expense'].includes(a.type) ? 1 : -1);
  const kids = new Map();
  const ids = new Set(accounts.map((a) => a.id));
  for (const a of accounts) {
    const p = a.parent_id && ids.has(a.parent_id) ? a.parent_id : null;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(a);
  }
  const out = [];
  const walk = (a, depth) => {
    const own = (sums.get(a.id)?.s || 0) * sign(a) || 0; // `|| 0` turns -0 into 0
    const node = { ...a, depth, balance_cents: own, total_cents: own, lines: sums.get(a.id)?.n || 0, children: 0 };
    out.push(node);
    for (const k of kids.get(a.id) || []) { const child = walk(k, depth + 1); node.total_cents += child.total_cents; node.children += 1; }
    return node;
  };
  for (const a of kids.get(null) || []) walk(a, 0);
  return out;
}

/** The chart grouped by type, with a total per type (top-level accounts' rolled-up balances). */
function grouped(opts) {
  const rows = tree(opts);
  return TYPES.map((t) => {
    const list = rows.filter((r) => r.type === t);
    return { type: t, label: TYPE_LABEL[t], rows: list, total_cents: list.filter((r) => r.depth === 0).reduce((s, r) => s + r.total_cents, 0) };
  });
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
function toCsv() {
  const codeOf = new Map(db.prepare('SELECT id, code FROM gl_accounts').all().map((r) => [r.id, r.code]));
  const lines = [['code', 'name', 'type', 'parent_code', 'description', 'maintenance', 'active', 'built_in']];
  for (const a of tree()) lines.push([a.code, a.name, a.type, a.parent_id ? codeOf.get(a.parent_id) : '', a.description || '', a.is_maintenance ? 'yes' : 'no', a.active ? 'yes' : 'no', a.system_key ? 'yes' : 'no']);
  return lines.map((l) => l.map(csvCell).join(',')).join('\r\n');
}

const yes = (v, dflt) => (v === undefined || v === '' ? dflt : /^(1|y|yes|true)$/i.test(String(v).trim()));

/**
 * Imports accounts from CSV (columns: code, name, type, parent_code,
 * description, maintenance, active). New codes are added; existing codes get
 * the new name, description, parent and maintenance flag (their type never
 * changes). All rows apply or none do. Returns { added, updated, unchanged }
 * or throws a 400 listing each row's problems.
 */
function importCsv(text, ax) {
  const R = require('./resources');
  const { parseCsv } = require('./accounting');
  const rows = parseCsv(String(text || '').replace(/^﻿/, ''));
  if (!rows.length) throw Object.assign(new Error('The file is empty.'), { status: 400 });
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const col = (name) => head.indexOf(name);
  if (col('code') < 0 || col('name') < 0) throw Object.assign(new Error('The first row must name the columns, with at least code and name (and type for new accounts).'), { status: 400 });
  const body = rows.slice(1).filter((r) => r.some((c) => String(c).trim()));
  if (body.length > 500) throw Object.assign(new Error('Import at most 500 accounts at a time.'), { status: 400 });
  const get = (r, name) => (col(name) >= 0 ? String(r[col(name)] ?? '').trim() : undefined);
  const result = { added: 0, updated: 0, unchanged: 0 };
  const problems = [];
  db.exec('SAVEPOINT chart_import');
  try {
    // Parents first: rows without a parent, then the rest, so a file can define both.
    const order = body.map((r, i) => ({ r, line: i + 2 })).sort((a, b) => (get(a.r, 'parent_code') ? 1 : 0) - (get(b.r, 'parent_code') ? 1 : 0));
    for (const { r, line } of order) {
      const code = get(r, 'code');
      const existing = code && db.prepare('SELECT * FROM gl_accounts WHERE code = ?').get(code);
      const input = { name: get(r, 'name') };
      const desc = get(r, 'description'); if (desc !== undefined) input.description = desc;
      const maint = get(r, 'maintenance'); if (maint !== undefined && maint !== '') input.is_maintenance = yes(maint) ? '1' : '0';
      const act = get(r, 'active'); if (act !== undefined && act !== '') input.active = yes(act) ? '1' : '0';
      const pc = get(r, 'parent_code');
      if (pc !== undefined) {
        if (!pc) input.parent_id = '';
        else {
          const parent = db.prepare('SELECT id FROM gl_accounts WHERE code = ?').get(pc);
          if (!parent) { problems.push(`Row ${line}: parent code ${pc} is not in the chart or the file.`); continue; }
          input.parent_id = String(parent.id);
        }
      }
      try {
        if (existing) {
          const type = get(r, 'type');
          if (type && type.toLowerCase() !== existing.type) { problems.push(`Row ${line}: ${code} is already ${/^[aeiou]/.test(existing.type) ? 'an' : 'a'} ${existing.type} account; an account's type never changes.`); continue; }
          const changed = Object.entries(input).some(([k, v]) => String(existing[k] ?? '') !== String(v ?? '') && !(k === 'parent_id' && !v && !existing.parent_id) && !(k === 'description' && !v && !existing.description));
          if (!changed) { result.unchanged += 1; continue; }
          R.update(ax, 'gl_accounts', existing.id, input, { source: 'form' });
          result.updated += 1;
        } else {
          R.create(ax, 'gl_accounts', { code, type: (get(r, 'type') || '').toLowerCase(), ...input }, { source: 'form' });
          result.added += 1;
        }
      } catch (err) {
        if (err.status === 403) throw err;
        problems.push(`Row ${line}${code ? ` (${code})` : ''}: ${(err.errors || [err.message]).join(' ')}`);
      }
    }
    if (problems.length) throw Object.assign(new Error(`Nothing was imported. Fix these rows and try again: ${problems.slice(0, 20).join(' ')}${problems.length > 20 ? ` …and ${problems.length - 20} more.` : ''}`), { status: 400, problems });
    db.exec('RELEASE chart_import');
    return result;
  } catch (err) {
    db.exec('ROLLBACK TO chart_import'); db.exec('RELEASE chart_import');
    throw err;
  }
}

module.exports = { TYPES, TYPE_LABEL, CODE_DIGITS, MAX_DEPTH, canManage, canView, rules, deactivateBlocker, deleteBlocker, tree, grouped, toCsv, importCsv };
