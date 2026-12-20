'use strict';
// Separate books per legal entity. Every journal entry belongs to one
// property, and each property's books are kept by one owner (usually its
// LLC): properties.books_owner_id. An entity's books are the journal lines of
// its properties: income statement, balance sheet, trial balance and general
// ledger, all in the entity's own currency. A holding company can be shown
// with the entities below it (consolidated), but only those in its currency:
// reports never add different currencies. Entries with no property, and
// properties not yet assigned, are listed as "not assigned" so nothing drops
// out of the totals.
// Changing a property's books entity moves its whole history with it (the
// ledger itself is never rewritten). Entity tax treatment and filings depend
// on the entity and the state (needs tax adviser review).

const { db } = require('../db');

const today = () => new Date().toISOString().slice(0, 10);
const TAX_NOTE = 'How each entity is taxed and what it must file depend on the entity type, its elections and the state (needs tax adviser review).';
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

/** Money in an entity's currency (falls back to the code when Intl does not know it). */
function money(cents, currency = 'USD') {
  const v = (cents || 0) / 100;
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(v); } catch { return `${currency} ${v.toFixed(2)}`; }
}

const owner = (id) => db.prepare('SELECT * FROM owners WHERE id = ?').get(id) || null;
const propsOf = (ownerId) => db.prepare('SELECT id, name, city, state FROM properties WHERE books_owner_id = ? ORDER BY name').all(ownerId);
const unassignedProps = () => db.prepare('SELECT id, name, city, state FROM properties WHERE books_owner_id IS NULL ORDER BY name').all();

/** The entity and every entity below it, each once (ownership loops are refused elsewhere, guarded here too). */
function tree(ownerId) {
  const out = []; const seen = new Set(); const queue = [ownerId];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const o = owner(id); if (!o) continue;
    out.push(o);
    for (const c of db.prepare('SELECT id FROM owners WHERE parent_owner_id = ? ORDER BY name').all(id)) queue.push(c.id);
  }
  return out;
}

// Line filter: a set of properties, optionally with the lines that have no property.
function scope({ propertyIds, company = false }) {
  const ids = propertyIds || [];
  const parts = [];
  const params = [];
  if (ids.length) { parts.push(`l.property_id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
  if (company) parts.push('l.property_id IS NULL');
  return { sql: parts.length ? `(${parts.join(' OR ')})` : '0', params };
}

/** Balance per account up to a date (debit-positive), with the account type. */
function balances(s, { from = '0000-01-01', to = today(), types = null } = {}) {
  const t = types ? `AND a.type IN (${types.map(() => '?').join(',')})` : '';
  return db.prepare(`SELECT a.id, a.code, a.name, a.type, SUM(l.debit_cents) AS debits, SUM(l.credit_cents) AS credits, SUM(l.debit_cents - l.credit_cents) AS net
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.entry_date BETWEEN ? AND ? ${t} AND ${s.sql} GROUP BY a.id ORDER BY a.code`).all(from, to, ...(types || []), ...s.params);
}

/**
 * The statements for one set of books: income statement for the dates,
 * balance sheet and trial balance as of the end date. Earnings not yet
 * closed are shown in equity: earlier years as retained earnings, this year
 * as current-year earnings, so the balance sheet always balances.
 */
function statements(s, { from, to }) {
  const pl = balances(s, { from, to, types: ['income', 'expense'] });
  const income = pl.filter((r) => r.type === 'income').map((r) => ({ ...r, amount_cents: -r.net })).filter((r) => r.amount_cents || r.debits || r.credits);
  const expenses = pl.filter((r) => r.type === 'expense').map((r) => ({ ...r, amount_cents: r.net })).filter((r) => r.amount_cents || r.debits || r.credits);
  const ti = income.reduce((a, r) => a + r.amount_cents, 0);
  const te = expenses.reduce((a, r) => a + r.amount_cents, 0);

  const all = balances(s, { to });
  const yearStart = `${to.slice(0, 4)}-01-01`;
  const earn = (rows) => rows.filter((r) => ['income', 'expense'].includes(r.type)).reduce((a, r) => a - r.net, 0);
  const retained = earn(balances(s, { to: new Date(Date.parse(`${yearStart}T00:00:00Z`) - 864e5).toISOString().slice(0, 10), types: ['income', 'expense'] }));
  const current = earn(balances(s, { from: yearStart, to, types: ['income', 'expense'] }));
  const side = (type, sign) => all.filter((r) => r.type === type && r.net).map((r) => ({ ...r, amount_cents: sign * r.net }));
  const assets = side('asset', 1); const liabilities = side('liability', -1); const equity = side('equity', -1);
  const sum = (rows) => rows.reduce((a, r) => a + r.amount_cents, 0);
  const ta = sum(assets); const tl = sum(liabilities); const tq = sum(equity) + retained + current;
  const debits = all.reduce((a, r) => a + r.debits, 0); const credits = all.reduce((a, r) => a + r.credits, 0);
  return {
    from, to,
    income: { income, expenses, total_income_cents: ti, total_expenses_cents: te, net_cents: ti - te },
    balance: { assets, liabilities, equity, retained_cents: retained, current_cents: current, total_assets_cents: ta, total_liabilities_cents: tl, total_equity_cents: tq, balances: ta === tl + tq },
    trial: { rows: all.filter((r) => r.debits || r.credits), debits, credits, balanced: debits === credits },
  };
}

/** Every line of a set of books for the dates, for the general ledger export. */
function generalLedger(s, { from, to }) {
  return db.prepare(`SELECT e.id AS entry_id, e.entry_date, e.memo AS entry_memo, e.source_type, a.code, a.name AS account, p.name AS property,
      l.debit_cents, l.credit_cents, l.memo
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id LEFT JOIN properties p ON p.id = l.property_id
    WHERE e.entry_date BETWEEN ? AND ? AND ${s.sql} ORDER BY e.entry_date, e.id, l.id`).all(from, to, ...s.params);
}

/**
 * Which books a person can open. `visible` is the property ids they may see
 * money for; an entity is listed when they can see at least one of its
 * properties, and marked partial when they cannot see them all. Admins also
 * get "not assigned" (properties without books and lines with no property).
 */
function overview(ax, visible, { from, to }) {
  const vis = new Set(visible);
  const rows = db.prepare('SELECT DISTINCT o.* FROM owners o JOIN properties p ON p.books_owner_id = o.id ORDER BY o.name').all()
    .map((o) => {
      const props = propsOf(o.id);
      const mine = props.filter((p) => vis.has(p.id));
      if (!mine.length) return null;
      const st = statements(scope({ propertyIds: mine.map((p) => p.id) }), { from, to });
      return { owner: o, currency: o.currency || 'USD', props: mine, partial: mine.length < props.length, st };
    }).filter(Boolean);
  let unassigned = null;
  const loose = unassignedProps().filter((p) => vis.has(p.id));
  const company = ax.isAdmin && Boolean(db.prepare('SELECT 1 FROM journal_lines WHERE property_id IS NULL LIMIT 1').get());
  if (loose.length || company) unassigned = { props: loose, company, st: statements(scope({ propertyIds: loose.map((p) => p.id), company }), { from, to }) };
  // Consolidated totals, one per currency (unassigned books count as USD).
  const totals = new Map();
  const add = (cur, st) => {
    const t = totals.get(cur) || { currency: cur, entities: 0, income_cents: 0, expenses_cents: 0, net_cents: 0, assets_cents: 0, liabilities_cents: 0, equity_cents: 0 };
    t.entities += 1; t.income_cents += st.income.total_income_cents; t.expenses_cents += st.income.total_expenses_cents; t.net_cents += st.income.net_cents;
    t.assets_cents += st.balance.total_assets_cents; t.liabilities_cents += st.balance.total_liabilities_cents; t.equity_cents += st.balance.total_equity_cents;
    totals.set(cur, t);
  };
  for (const r of rows) add(r.currency, r.st);
  if (unassigned) add('USD', unassigned.st);
  return { rows, unassigned, totals: [...totals.values()] };
}

/**
 * One entity's books. With `consolidated`, the entities below it in the same
 * currency are included; those in another currency are listed, not added.
 */
function entityBooks(ownerId, visible, { from, to, consolidated = false }) {
  const o = owner(ownerId); if (!o) return null;
  const cur = o.currency || 'USD';
  const vis = new Set(visible);
  const members = consolidated ? tree(ownerId) : [o];
  const included = members.filter((m) => (m.currency || 'USD') === cur);
  const otherCurrency = members.filter((m) => (m.currency || 'USD') !== cur);
  const all = included.flatMap((m) => propsOf(m.id).map((p) => ({ ...p, books_owner: m.name, books_owner_id: m.id })));
  const props = all.filter((p) => vis.has(p.id));
  if (!props.length) return null;
  const s = scope({ propertyIds: props.map((p) => p.id) });
  return {
    owner: o, currency: cur, props, partial: props.length < all.length, consolidated, included, otherCurrency,
    hasBelow: db.prepare('SELECT 1 FROM owners WHERE parent_owner_id = ? LIMIT 1').get(ownerId) != null,
    st: statements(s, { from, to }), scope: s,
  };
}

/** Admin only: properties with no books entity and lines with no property. */
function unassignedBooks({ from, to }) {
  const props = unassignedProps();
  const s = scope({ propertyIds: props.map((p) => p.id), company: true });
  return { owner: null, currency: 'USD', props, partial: false, consolidated: false, included: [], otherCurrency: [], hasBelow: false, st: statements(s, { from, to }), scope: s };
}

/** Rule for the property form: the books entity must own the property, when it has owners. */
function propertyRule(d, row) {
  const v = d.books_owner_id;
  if (!v) return [];
  if (!owner(v)) return ['books kept by: choose an owner from the list.'];
  if (!row) return [];
  const owners = db.prepare('SELECT owner_id FROM property_ownerships WHERE property_id = ?').all(row.id).map((r) => r.owner_id);
  if (owners.length && !owners.includes(Number(v))) return ['books kept by: choose one of this property\'s owners.'];
  return [];
}

/** When an owner is added to a property that has no books entity yet and it is the only owner, it keeps the books. */
function fillFromOwnership(propertyId) {
  db.prepare(`UPDATE properties SET books_owner_id = (SELECT owner_id FROM property_ownerships WHERE property_id = ?)
    WHERE id = ? AND books_owner_id IS NULL AND (SELECT COUNT(*) FROM property_ownerships WHERE property_id = ?) = 1`).run(propertyId, propertyId, propertyId);
}

const csv = (rows) => rows.map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
const amt = (c) => ((c || 0) / 100).toFixed(2);

module.exports = { TAX_NOTE, money, tree, scope, statements, generalLedger, overview, entityBooks, unassignedBooks, propertyRule, fillFromOwnership, csv, amt, isDate, today };
