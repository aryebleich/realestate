'use strict';
// Exports of one set of books (lib/books) as files that QuickBooks Online and
// Xero import: the chart of accounts and the journal entries for a date range.
// No account or keys are needed: the files are downloaded and imported by
// hand. Live sync is a later adapter that switches on with keys.
//  - QuickBooks Online: chart of accounts (Account Number, Account Name, Type,
//    Detail Type) and journal entries (Journal No, Journal Date, Account Name,
//    Debits, Credits, Description, Class). Accounts are matched by name;
//    sub-accounts are "Parent:Child". The property goes in Class.
//  - Xero: chart of accounts (*Code, *Name, *Type, *Tax Code, Description) and
//    manual journals (*Narration, *Date, Description, *AccountCode, *TaxRate,
//    *Amount with debits positive and credits negative, tracking "Property").
// Import templates change from time to time and tax codes depend on the
// organisation's region: the page says to compare with the current template
// before the first import. Every export is recorded, so the page can warn
// before the same entries are exported twice.

const { db } = require('../db');
const B = require('./books');

const TARGETS = { qbo: 'QuickBooks Online', xero: 'Xero' };
const KINDS = { accounts: 'Chart of accounts', journal: 'Journal entries' };
const CHECK_NOTE = 'Compare the columns with the current import template before the first import; Xero reads dates in your organisation\'s date format and tax codes depend on its region (the file uses YYYY-MM-DD and "Tax Exempt").';

const accountsAll = () => db.prepare('SELECT a.*, (SELECT name FROM gl_accounts p WHERE p.id = a.parent_id) AS parent_name FROM gl_accounts a ORDER BY a.code').all();
const bankIds = () => new Set(db.prepare('SELECT gl_account_id AS id FROM bank_accounts').all().map((r) => r.id));
const qboName = (a) => (a.parent_name ? `${a.parent_name}:${a.name}` : a.name);

/**
 * QuickBooks Online account type and detail type for one of our accounts.
 * Our receivables and payables go to ordinary current asset / liability
 * accounts: QuickBooks needs a customer or vendor on every line of its own
 * A/R and A/P accounts, which a journal import does not carry.
 */
function qboType(a, banks) {
  if (a.type === 'asset') {
    if (a.system_key === 'cash' || banks.has(a.id)) return ['Bank', 'Checking'];
    if (a.system_key === 'undeposited') return ['Other Current Assets', 'Undeposited Funds'];
    return ['Other Current Assets', 'Other Current Assets'];
  }
  if (a.type === 'liability') {
    return ['Other Current Liabilities', 'Other Current Liabilities'];
  }
  if (a.type === 'equity') return ['Equity', a.system_key === 'distributions' ? 'Partner Distributions' : 'Owner\'s Equity'];
  if (a.type === 'income') return ['Income', 'Service/Fee Income'];
  return ['Expenses', a.system_key === 'repairs' ? 'Repair & Maintenance' : 'Other Miscellaneous Service Cost'];
}

/** Xero account type for one of our accounts (bank accounts are added in Xero's bank screen). */
function xeroType(a) {
  return { asset: 'CURRENT', liability: 'CURRLIAB', equity: 'EQUITY', income: 'REVENUE', expense: 'EXPENSE' }[a.type];
}

/** Accounts used by these books (or every active account when none are used yet). */
function accountsFor(scope) {
  const used = new Set(db.prepare(`SELECT DISTINCT l.account_id AS id FROM journal_lines l WHERE ${scope.sql}`).all(...scope.params).map((r) => r.id));
  const all = accountsAll();
  const keep = used.size ? all.filter((a) => used.has(a.id) || (a.active && all.some((c) => c.parent_id === a.id && used.has(c.id)))) : all.filter((a) => a.active);
  // Parents first, so an import creates them before their sub-accounts.
  return keep.sort((x, y) => (x.parent_id ? 1 : 0) - (y.parent_id ? 1 : 0) || String(x.code).localeCompare(String(y.code)));
}

function chartRows(target, scope) {
  const banks = bankIds();
  const accts = accountsFor(scope);
  if (target === 'qbo') {
    return [['Account Number', 'Account Name', 'Type', 'Detail Type', 'Description'],
      ...accts.map((a) => { const [t, d] = qboType(a, banks); return [a.code, qboName(a), t, d, a.description || '']; })];
  }
  return [['*Code', '*Name', '*Type', '*Tax Code', 'Description'],
    ...accts.filter((a) => !(a.system_key === 'cash' || banks.has(a.id))).map((a) => [a.code, a.name, xeroType(a), 'Tax Exempt', a.description || ''])];
}

/** Journal lines grouped by entry, in date order. */
function entries(scope, { from, to }) {
  const lines = db.prepare(`SELECT e.id AS entry_id, e.entry_date, e.memo AS entry_memo, l.account_id, l.debit_cents, l.credit_cents, l.memo, p.name AS property
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id LEFT JOIN properties p ON p.id = l.property_id
    WHERE e.entry_date BETWEEN ? AND ? AND ${scope.sql} ORDER BY e.entry_date, e.id, l.id`).all(from, to, ...scope.params);
  const byId = new Map(accountsAll().map((a) => [a.id, a]));
  const out = [];
  for (const l of lines) {
    let e = out[out.length - 1];
    if (!e || e.id !== l.entry_id) { e = { id: l.entry_id, date: l.entry_date, memo: l.entry_memo, lines: [] }; out.push(e); }
    e.lines.push({ ...l, account: byId.get(l.account_id) });
  }
  return out;
}

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

function journalRows(target, scope, d) {
  const list = entries(scope, d);
  if (target === 'qbo') {
    const rows = [['Journal No', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description', 'Class']];
    for (const e of list) for (const l of e.lines) {
      rows.push([`TR-${e.id}`, e.date, qboName(l.account), l.debit_cents ? B.amt(l.debit_cents) : '', l.credit_cents ? B.amt(l.credit_cents) : '', clip(l.memo || e.memo, 4000), l.property || '']);
    }
    return { rows, count: list.length };
  }
  const rows = [['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1']];
  for (const e of list) for (const l of e.lines) {
    rows.push([clip(`TR-${e.id} ${e.memo}`, 200), e.date, clip(l.memo || e.memo, 200), l.account.code, 'Tax Exempt', B.amt(l.debit_cents - l.credit_cents), l.property ? 'Property' : '', l.property || '']);
  }
  return { rows, count: list.length };
}

/** Earlier journal exports of the same books to the same target that overlap these dates. */
function overlaps(bookKey, target, { from, to }) {
  return db.prepare(`SELECT x.*, u.display_name AS by_name FROM accounting_exports x LEFT JOIN users u ON u.id = x.created_by
    WHERE x.book_key = ? AND x.target = ? AND x.kind = 'journal' AND x.from_date <= ? AND x.to_date >= ? ORDER BY x.id DESC`).all(bookKey, target, to, from);
}

const history = (bookKey) => db.prepare(`SELECT x.*, u.display_name AS by_name FROM accounting_exports x LEFT JOIN users u ON u.id = x.created_by
  WHERE x.book_key = ? ORDER BY x.id DESC LIMIT 20`).all(bookKey);

/** Builds the file and records the export. bookKey: "entity-<id>[-consolidated]" or "unassigned". */
function exportFile({ bookKey, name, scope, target, kind, from, to, userId }) {
  if (!TARGETS[target]) throw Object.assign(new Error('Choose QuickBooks Online or Xero.'), { status: 400 });
  if (!KINDS[kind]) throw Object.assign(new Error('Choose the chart of accounts or journal entries.'), { status: 400 });
  const out = kind === 'accounts' ? { rows: chartRows(target, scope), count: null } : journalRows(target, scope, { from, to });
  const count = kind === 'accounts' ? out.rows.length - 1 : out.count;
  db.prepare(`INSERT INTO accounting_exports (book_key, book_name, target, kind, from_date, to_date, item_count, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(bookKey, name, target, kind, kind === 'journal' ? from : null, kind === 'journal' ? to : null, count, userId);
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'books';
  const file = `${slug}-${target}-${kind === 'accounts' ? 'chart-of-accounts' : `journal-${from}-to-${to}`}.csv`;
  return { file, csv: B.csv(out.rows), count };
}

module.exports = { TARGETS, KINDS, CHECK_NOTE, chartRows, journalRows, entries, overlaps, history, exportFile, qboType, xeroType };
