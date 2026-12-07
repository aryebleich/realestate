'use strict';
// Report writer: datasets with fixed, scoped SQL; a definition picks columns,
// filters, grouping, totals and sort. Definitions never contain SQL, so a
// saved or AI-written report can only read what its owner may read.
// Natural-language questions become a definition (AI when enabled, keyword
// rules otherwise), shown to the user before it runs.

const { db } = require('../db');
const ai = require('./ai');

const C = (label, type, expr) => ({ label, type, expr });
const DATASETS = {
  rent_roll: {
    label: 'Rent roll (leases)', date: 'start_date',
    from: `leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id`, property: 'u.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), portfolio: C('Portfolio', 'text', 'p.portfolio'), unit: C('Unit', 'text', 'u.unit_number'),
      bedrooms: C('Bedrooms', 'int', 'u.bedrooms'), status: C('Lease status', 'text', 'l.status'),
      residents: C('Residents', 'text', "(SELECT GROUP_CONCAT(r.first_name || ' ' || r.last_name, ', ') FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id)"),
      start_date: C('Start', 'date', 'l.start_date'), end_date: C('End', 'date', 'l.end_date'),
      rent: C('Rent', 'money', 'l.rent_cents'), market_rent: C('Market rent', 'money', 'u.market_rent_cents'), deposit: C('Deposit', 'money', 'l.deposit_cents'),
      balance: C('Balance', 'money', "(SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) FROM journal_lines jl JOIN gl_accounts a ON a.id = jl.account_id AND a.system_key = 'ar' WHERE jl.lease_id = l.id)"),
      month: C('Start month', 'text', 'substr(l.start_date, 1, 7)'),
    },
  },
  units: {
    label: 'Units and vacancy', from: 'units u JOIN properties p ON p.id = u.property_id', property: 'u.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), portfolio: C('Portfolio', 'text', 'p.portfolio'), city: C('City', 'text', 'p.city'), unit: C('Unit', 'text', 'u.unit_number'),
      bedrooms: C('Bedrooms', 'int', 'u.bedrooms'), bathrooms: C('Bathrooms', 'decimal', 'u.bathrooms'), sqft: C('Sq ft', 'int', 'u.area_sqft'),
      status: C('Status', 'text', 'u.status'), market_rent: C('Market rent', 'money', 'u.market_rent_cents'),
    },
  },
  charges: {
    label: 'Charges (receivables)', date: 'due_date',
    from: 'charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id', property: 'u.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), unit: C('Unit', 'text', 'u.unit_number'), lease_id: C('Lease #', 'int', 'c.lease_id'),
      kind: C('Type', 'text', 'c.kind'), status: C('Status', 'text', 'c.status'), due_date: C('Due', 'date', 'c.due_date'), month: C('Month', 'text', 'substr(c.due_date, 1, 7)'),
      amount: C('Amount', 'money', 'c.amount_cents'),
      remaining: C('Unpaid', 'money', "CASE WHEN c.status = 'void' THEN 0 ELSE c.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0) END"),
    },
  },
  payments: {
    label: 'Payments received', date: 'received_on',
    from: 'payments pm JOIN leases l ON l.id = pm.lease_id JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id', property: 'u.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), portfolio: C('Portfolio', 'text', 'p.portfolio'), unit: C('Unit', 'text', 'u.unit_number'), lease_id: C('Lease #', 'int', 'pm.lease_id'),
      method: C('Method', 'text', 'pm.method'), status: C('Status', 'text', 'pm.status'), received_on: C('Received', 'date', 'pm.received_on'), month: C('Month', 'text', 'substr(pm.received_on, 1, 7)'),
      amount: C('Amount', 'money', 'pm.amount_cents'), reference: C('Reference', 'text', 'pm.reference'),
    },
  },
  bills: {
    label: 'Bills (payables)', date: 'bill_date',
    from: 'bills b JOIN properties p ON p.id = b.property_id LEFT JOIN vendors v ON v.id = b.vendor_id JOIN gl_accounts a ON a.id = b.account_id', property: 'b.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), vendor: C('Vendor', 'text', 'v.company_name'), account: C('Account', 'text', "a.code || ' ' || a.name"),
      status: C('Status', 'text', 'b.status'), bill_date: C('Bill date', 'date', 'b.bill_date'), due_date: C('Due', 'date', 'b.due_date'), paid_on: C('Paid', 'date', 'b.paid_on'),
      month: C('Month', 'text', 'substr(b.bill_date, 1, 7)'), amount: C('Amount', 'money', 'b.amount_cents'), invoice: C('Invoice #', 'text', 'b.invoice_number'),
    },
  },
  work_orders: {
    label: 'Work orders', date: 'created',
    from: 'work_orders w JOIN properties p ON p.id = w.property_id LEFT JOIN units u ON u.id = w.unit_id LEFT JOIN vendors v ON v.id = w.vendor_id', property: 'w.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), unit: C('Unit', 'text', 'u.unit_number'), title: C('Title', 'text', 'w.title'), category: C('Category', 'text', 'w.category'),
      priority: C('Priority', 'text', 'w.priority'), status: C('Status', 'text', 'w.status'), vendor: C('Vendor', 'text', 'v.company_name'), source: C('Source', 'text', 'w.source'),
      created: C('Created', 'date', 'substr(w.created_at, 1, 10)'), month: C('Month', 'text', 'substr(w.created_at, 1, 7)'),
      days_open: C('Days to complete', 'decimal', "ROUND(julianday(COALESCE(w.completed_at, datetime('now'))) - julianday(w.created_at), 1)"),
    },
  },
  prospects: {
    label: 'Leads (guest cards)', date: 'created', staffOnly: true,
    from: 'prospects pr JOIN properties p ON p.id = pr.property_id', property: 'pr.property_id',
    columns: {
      property: C('Property', 'text', 'p.name'), name: C('Name', 'text', "pr.first_name || ' ' || pr.last_name"), source: C('Source', 'text', 'pr.source'), stage: C('Stage', 'text', 'pr.stage'),
      created: C('Created', 'date', 'substr(pr.created_at, 1, 10)'), month: C('Month', 'text', 'substr(pr.created_at, 1, 7)'), budget: C('Budget', 'money', 'pr.budget_cents'),
    },
  },
  ledger: {
    label: 'General ledger lines', date: 'date',
    from: 'journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id LEFT JOIN properties p ON p.id = jl.property_id', property: 'jl.property_id',
    columns: {
      date: C('Date', 'date', 'e.entry_date'), month: C('Month', 'text', 'substr(e.entry_date, 1, 7)'), property: C('Property', 'text', 'p.name'),
      account: C('Account', 'text', "a.code || ' ' || a.name"), account_type: C('Account type', 'text', 'a.type'), memo: C('Memo', 'text', 'e.memo'), source: C('Source', 'text', 'e.source_type'),
      debit: C('Debit', 'money', 'jl.debit_cents'), credit: C('Credit', 'money', 'jl.credit_cents'), net: C('Net (debit − credit)', 'money', 'jl.debit_cents - jl.credit_cents'),
    },
  },
};

const OPS = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=', contains: 'LIKE' };
const AGG = ['count', 'sum', 'avg', 'min', 'max'];

/** Property ids a user may report on (staff: managed; owners: owned; admin: all). */
function propertyIdsFor(ax) {
  if (ax.isAdmin) return db.prepare('SELECT id FROM properties').all().map((r) => r.id);
  const ids = new Set();
  if (ax.roles.has('property_manager')) db.prepare('SELECT property_id FROM property_staff WHERE user_id = ?').all(ax.userId).forEach((r) => ids.add(r.property_id));
  if (ax.roles.has('owner')) db.prepare('SELECT po.property_id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ?').all(ax.userId).forEach((r) => ids.add(r.property_id));
  return [...ids];
}
const canReport = (ax) => ax.isAdmin || ax.roles.has('property_manager') || ax.roles.has('owner');

function catalog(ax) {
  return Object.entries(DATASETS).filter(([, d]) => !d.staffOnly || ax.isAdmin || ax.roles.has('property_manager'))
    .map(([key, d]) => ({ key, label: d.label, columns: Object.entries(d.columns).map(([k, c]) => ({ key: k, label: c.label, type: c.type })) }));
}

const err400 = (m) => Object.assign(new Error(m), { status: 400 });

/** Checks and normalises a definition against the dataset's columns. */
function normalize(def, ax) {
  const ds = DATASETS[def?.dataset];
  if (!ds || (ds.staffOnly && !(ax.isAdmin || ax.roles.has('property_manager')))) throw err400('Choose a dataset.');
  const col = (k) => { if (!Object.hasOwn(ds.columns, k)) throw err400(`Unknown column: ${k}`); return k; };
  const out = { dataset: def.dataset, columns: [], filters: [], group_by: null, aggregates: [], sort: null, limit: 500 };
  out.group_by = def.group_by ? col(def.group_by) : null;
  for (const a of def.aggregates || []) {
    if (!AGG.includes(a.fn)) throw err400(`Unknown total: ${a.fn}`);
    if (a.fn !== 'count' && !['money', 'int', 'decimal'].includes(ds.columns[col(a.column)].type)) throw err400(`${a.fn} needs a number column.`);
    out.aggregates.push({ fn: a.fn, column: a.fn === 'count' ? null : a.column });
  }
  if (out.group_by && !out.aggregates.length) out.aggregates.push({ fn: 'count', column: null });
  out.columns = out.group_by ? [out.group_by] : (def.columns || []).map(col);
  if (!out.group_by && !out.columns.length) out.columns = Object.keys(ds.columns).slice(0, 8);
  for (const f of def.filters || []) {
    if (!OPS[f.op]) throw err400(`Unknown filter: ${f.op}`);
    out.filters.push({ column: col(f.column), op: f.op, value: String(f.value ?? '').slice(0, 200) });
  }
  if (def.sort?.column) {
    const isAgg = /^(count|sum|avg|min|max)_/.test(def.sort.column);
    out.sort = { column: isAgg ? def.sort.column : col(def.sort.column), dir: def.sort.dir === 'asc' ? 'asc' : 'desc' };
  }
  out.limit = Math.min(Math.max(Number.parseInt(def.limit, 10) || 500, 1), 5000);
  return out;
}

function run(definition, ax) {
  if (!canReport(ax)) throw Object.assign(new Error('Reports are for staff and owners.'), { status: 403 });
  const def = normalize(definition, ax);
  const ds = DATASETS[def.dataset];
  const props = propertyIdsFor(ax);
  const where = [props.length ? `${ds.property} IN (${props.map(() => '?').join(',')})` : '0'];
  const params = [...props];
  for (const f of def.filters) {
    const c = ds.columns[f.column];
    let v = f.value;
    if (c.type === 'money' && f.op !== 'contains') v = Math.round(Number(String(v).replace(/[$,]/g, '')) * 100);
    else if (['int', 'decimal'].includes(c.type) && f.op !== 'contains') v = Number(v);
    if (f.op === 'contains') { where.push(`${c.expr} LIKE ?`); params.push(`%${v}%`); }
    else { where.push(`${c.expr} ${OPS[f.op]} ?`); params.push(v); }
  }
  const select = [];
  const outCols = [];
  if (def.group_by) {
    select.push(`${ds.columns[def.group_by].expr} AS "${def.group_by}"`);
    outCols.push({ key: def.group_by, ...ds.columns[def.group_by] });
    for (const a of def.aggregates) {
      const key = `${a.fn}_${a.column || 'rows'}`;
      select.push(a.fn === 'count' ? `COUNT(*) AS "${key}"` : `${a.fn.toUpperCase()}(${ds.columns[a.column].expr}) AS "${key}"`);
      const base = a.column ? ds.columns[a.column] : null;
      outCols.push({ key, label: a.fn === 'count' ? 'Count' : `${a.fn[0].toUpperCase()}${a.fn.slice(1)} of ${base.label.toLowerCase()}`, type: a.fn === 'count' ? 'int' : base.type });
    }
  } else {
    for (const k of def.columns) { select.push(`${ds.columns[k].expr} AS "${k}"`); outCols.push({ key: k, ...ds.columns[k] }); }
  }
  let sql = `SELECT ${select.join(', ')} FROM ${ds.from} WHERE ${where.join(' AND ')}`;
  if (def.group_by) sql += ` GROUP BY ${ds.columns[def.group_by].expr}`;
  const sortKey = def.sort && outCols.some((c) => c.key === def.sort.column) ? def.sort : def.group_by ? { column: def.group_by, dir: 'asc' } : null;
  if (sortKey) sql += ` ORDER BY "${sortKey.column}" ${sortKey.dir.toUpperCase()}`;
  sql += ' LIMIT ?';
  const rows = db.prepare(sql).all(...params, def.limit);
  const totals = {};
  for (const c of outCols) if (c.type === 'money' || (def.group_by && /^count_/.test(c.key))) totals[c.key] = rows.reduce((s, r) => s + (Number(r[c.key]) || 0), 0);
  return { definition: def, columns: outCols, rows, totals, dataset: { key: def.dataset, label: ds.label } };
}

function toCsv(result) {
  const q = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no spreadsheet formulas
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const val = (c, v) => (c.type === 'money' && v !== null && v !== undefined ? (v / 100).toFixed(2) : v);
  return [result.columns.map((c) => q(c.label)).join(','), ...result.rows.map((r) => result.columns.map((c) => q(val(c, r[c.key]))).join(','))].join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// Natural-language questions
// ---------------------------------------------------------------------------
function rangeFilter(text, dateCol) {
  if (!dateCol) return [];
  const t = text.toLowerCase();
  const d = new Date();
  const iso = (x) => x.toISOString().slice(0, 10);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (/this month/.test(t)) return [{ column: dateCol, op: 'gte', value: iso(new Date(Date.UTC(y, m, 1))) }];
  if (/last month/.test(t)) return [{ column: dateCol, op: 'gte', value: iso(new Date(Date.UTC(y, m - 1, 1))) }, { column: dateCol, op: 'lt', value: iso(new Date(Date.UTC(y, m, 1))) }];
  if (/this year|ytd|year to date/.test(t)) return [{ column: dateCol, op: 'gte', value: `${y}-01-01` }];
  if (/last year/.test(t)) return [{ column: dateCol, op: 'gte', value: `${y - 1}-01-01` }, { column: dateCol, op: 'lt', value: `${y}-01-01` }];
  const n = /last (\d{1,3}) days/.exec(t);
  if (n) return [{ column: dateCol, op: 'gte', value: iso(new Date(Date.now() - Number(n[1]) * 86400000)) }];
  return [];
}

function keywordDefinition(question) {
  const t = String(question).toLowerCase();
  const pick = [
    [/\b(bill|invoice|payable|vendor spend|spend|expense)s?\b/, 'bills'], [/\b(work order|repair|maintenance|ticket)s?\b/, 'work_orders'],
    [/\b(lead|prospect|guest card|tour)s?\b/, 'prospects'], [/\b(payment|collected|collection|received)s?\b/, 'payments'],
    [/\b(charge|owed|delinquen|balance|unpaid|receivable|late fee)s?\b/, 'charges'], [/\b(vacan|unit|occupan)/, 'units'],
    [/\b(ledger|journal|account)s?\b/, 'ledger'], [/\b(lease|rent roll|resident|tenant)s?\b/, 'rent_roll'],
  ].find(([re]) => re.test(t));
  const dataset = pick ? pick[1] : 'rent_roll';
  const ds = DATASETS[dataset];
  const def = { dataset, filters: rangeFilter(t, ds.date), aggregates: [] };
  const by = /\b(?:by|per|for each|each)\s+(property|month|status|category|vendor|source|stage|method|kind|type|account|priority|unit|portfolio|bedrooms?)\b/.exec(t);
  const map = { type: 'kind', bedroom: 'bedrooms' };
  if (by) {
    const g = map[by[1]] || by[1];
    def.group_by = Object.hasOwn(ds.columns, g) ? g : Object.hasOwn(ds.columns, 'kind') && g === 'kind' ? 'kind' : null;
  }
  const money = Object.entries(ds.columns).find(([k, c]) => c.type === 'money' && (t.includes(k) || (k === 'remaining' && /owed|unpaid|outstanding|balance/.test(t))))?.[0]
    || Object.entries(ds.columns).find(([, c]) => c.type === 'money')?.[0];
  if (/\b(total|sum|how much)\b/.test(t) && money) def.aggregates.push({ fn: 'sum', column: money });
  if (/\b(average|avg|mean)\b/.test(t)) {
    const num = /days|time|long/.test(t) && ds.columns.days_open ? 'days_open' : money;
    if (num) def.aggregates.push({ fn: 'avg', column: num });
  }
  if (/\b(how many|count|number of)\b/.test(t) || (def.group_by && !def.aggregates.length)) def.aggregates.push({ fn: 'count', column: null });
  if (def.aggregates.length && !def.group_by) def.group_by = ds.columns.property ? 'property' : null;
  for (const [word, col, val] of [[/\bopen\b/, 'status', 'open'], [/\bvacant\b/, 'status', 'vacant'], [/\bactive\b/, 'status', 'active'], [/\bpaid\b/, 'status', 'paid'], [/\bemergenc/, 'priority', 'emergency'], [/\bunpaid|owed|outstanding|delinquen/, 'status', 'open']]) {
    if (word.test(t) && ds.columns[col]) { def.filters.push({ column: col, op: 'eq', value: val }); break; }
  }
  if (def.group_by && def.aggregates[0]) def.sort = { column: `${def.aggregates[0].fn}_${def.aggregates[0].column || 'rows'}`, dir: 'desc' };
  return def;
}

function nlSchema(ax) {
  const cat = catalog(ax);
  const allCols = [...new Set(cat.flatMap((d) => d.columns.map((c) => c.key)))];
  return {
    type: 'object', additionalProperties: false, required: ['dataset', 'columns', 'filters', 'group_by', 'aggregates', 'sort', 'explanation'],
    properties: {
      dataset: { type: 'string', enum: cat.map((d) => d.key) },
      columns: { type: 'array', items: { type: 'string', enum: allCols } },
      filters: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['column', 'op', 'value'], properties: { column: { type: 'string', enum: allCols }, op: { type: 'string', enum: Object.keys(OPS) }, value: { type: 'string' } } } },
      group_by: { anyOf: [{ type: 'string', enum: allCols }, { type: 'null' }] },
      aggregates: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['fn', 'column'], properties: { fn: { type: 'string', enum: AGG }, column: { anyOf: [{ type: 'string', enum: allCols }, { type: 'null' }] } } } },
      sort: { anyOf: [{ type: 'object', additionalProperties: false, required: ['column', 'dir'], properties: { column: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } } }, { type: 'null' }] },
      explanation: { type: 'string' },
    },
  };
}

/** Question → definition (not yet run). */
async function fromQuestion(question, ax) {
  const q = String(question || '').trim().slice(0, 500);
  if (!q) throw err400('Ask a question.');
  let note = 'Matched by keywords (AI is off). Adjust the report below if it is not what you meant.';
  if (ai.enabled()) {
    try {
      return await aiDefinition(q, ax);
    } catch (err) {
      if (err.status === 400) throw err;
      note = `Matched by keywords (${err instanceof ai.AiRefused ? 'the AI declined this question' : 'the AI is unavailable right now'}). Adjust the report below if it is not what you meant.`;
    }
  }
  const def = keywordDefinition(q);
  return { definition: normalize(def, ax), explanation: note, method: 'keywords' };
}

async function aiDefinition(q, ax) {
  {
    const cat = catalog(ax);
    const out = await ai.json({
      feature: 'report_question', userId: ax.userId, schema: nlSchema(ax), effort: 'low', maxTokens: 3000,
      system: `Turn a property manager's question into a report definition over these datasets (money columns are in cents; filter money in dollars; dates are YYYY-MM-DD; today is ${new Date().toISOString().slice(0, 10)}).
Datasets:\n${cat.map((d) => `- ${d.key} (${d.label}): ${d.columns.map((c) => `${c.key}:${c.type}`).join(', ')}`).join('\n')}
Use only columns of the chosen dataset. For totals use group_by with aggregates (sum/avg/count). Aggregate result keys are <fn>_<column> or count_rows, usable in sort. explanation: one sentence describing the report.`,
      content: q,
    });
    const { explanation, ...def } = out;
    if (def.columns && def.group_by) def.columns = [];
    return { definition: normalize(def, ax), explanation, method: 'ai' };
  }
}

// ---------------------------------------------------------------------------
// KPI dashboard
// ---------------------------------------------------------------------------
function months(n) {
  const out = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return out;
}

function kpis(ax) {
  const props = propertyIdsFor(ax);
  const ph = props.map(() => '?').join(',') || 'NULL';
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const units = one(`SELECT COUNT(*) AS n, SUM(status IN ('occupied', 'notice')) AS occ, SUM(status IN ('vacant', 'make_ready')) AS vac FROM units WHERE property_id IN (${ph})`, ...props);
  const month = new Date().toISOString().slice(0, 7);
  const billed = one(`SELECT COALESCE(SUM(c.amount_cents), 0) AS s FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph}) AND c.status != 'void' AND substr(c.due_date, 1, 7) = ?`, ...props, month).s;
  const collectedOnCharges = one(`SELECT COALESCE(SUM(pa.amount_cents), 0) AS s FROM payment_allocations pa JOIN charges c ON c.id = pa.charge_id JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph}) AND c.status != 'void' AND substr(c.due_date, 1, 7) = ?`, ...props, month).s;
  const delinquent = one(`SELECT COALESCE(SUM(c.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM payment_allocations WHERE charge_id = c.id), 0)), 0) AS s, COUNT(DISTINCT c.lease_id) AS leases
    FROM charges c JOIN leases l ON l.id = c.lease_id JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph}) AND c.status = 'open' AND c.due_date < date('now')`, ...props);
  const wo = one(`SELECT SUM(status NOT IN ('completed', 'cancelled')) AS open, SUM(priority = 'emergency' AND status NOT IN ('completed', 'cancelled')) AS emerg,
      AVG(CASE WHEN completed_at IS NOT NULL AND created_at >= datetime('now', '-90 days') THEN julianday(completed_at) - julianday(created_at) END) AS avg_days
    FROM work_orders WHERE property_id IN (${ph})`, ...props);
  const expiring = one(`SELECT COUNT(*) AS n FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph}) AND l.status IN ('active', 'notice') AND l.end_date BETWEEN date('now') AND date('now', '+60 days')`, ...props).n;
  const leads = one(`SELECT COUNT(*) AS n, SUM(stage = 'leased') AS won FROM prospects WHERE property_id IN (${ph}) AND created_at >= datetime('now', '-30 days')`, ...props);
  const apPending = one(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM bills WHERE property_id IN (${ph}) AND status IN ('pending_approval', 'approved')`, ...props);
  const ms = months(12);
  const series = (sql) => {
    const rows = new Map(all(sql, ...props, ms[0]).map((r) => [r.m, r]));
    return ms.map((m) => ({ month: m, ...(rows.get(m) || {}) }));
  };
  const finance = series(`SELECT substr(e.entry_date, 1, 7) AS m,
      SUM(CASE WHEN a.type = 'income' THEN jl.credit_cents - jl.debit_cents ELSE 0 END) AS income,
      SUM(CASE WHEN a.type = 'expense' THEN jl.debit_cents - jl.credit_cents ELSE 0 END) AS expenses
    FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id
    WHERE jl.property_id IN (${ph}) AND e.entry_date >= ? || '-01' GROUP BY m`).map((r) => ({ month: r.month, income: r.income || 0, expenses: r.expenses || 0, noi: (r.income || 0) - (r.expenses || 0) }));
  const workOrders = series(`SELECT substr(created_at, 1, 7) AS m, COUNT(*) AS opened, SUM(status = 'completed') AS completed FROM work_orders WHERE property_id IN (${ph}) AND created_at >= ? || '-01' GROUP BY m`)
    .map((r) => ({ month: r.month, opened: r.opened || 0, completed: r.completed || 0 }));
  return {
    units: units.n || 0, occupied: units.occ || 0, vacant: units.vac || 0,
    occupancy_pct: units.n ? Math.round(((units.occ || 0) / units.n) * 1000) / 10 : null,
    billed_cents: billed, collected_cents: collectedOnCharges, collection_rate_pct: billed ? Math.round((collectedOnCharges / billed) * 1000) / 10 : null,
    delinquent_cents: delinquent.s, delinquent_leases: delinquent.leases,
    open_work_orders: wo.open || 0, emergencies: wo.emerg || 0, avg_days_to_complete: wo.avg_days ? Math.round(wo.avg_days * 10) / 10 : null,
    expiring_60: expiring, leads_30: leads.n || 0, leased_30: leads.won || 0,
    ap_pending: apPending.n, ap_pending_cents: apPending.s,
    finance, workOrders, month,
  };
}

// ---------------------------------------------------------------------------
// Saved and scheduled reports
// ---------------------------------------------------------------------------
function save(userId, name, definition, schedule = 'none') {
  if (!['none', 'daily', 'weekly', 'monthly'].includes(schedule)) throw err400('Unknown schedule.');
  return db.prepare('INSERT INTO saved_reports (user_id, name, definition_json, schedule) VALUES (?, ?, ?, ?) RETURNING id')
    .get(userId, String(name).trim().slice(0, 120) || 'Report', JSON.stringify(definition), schedule).id;
}
const savedFor = (userId) => db.prepare('SELECT * FROM saved_reports WHERE user_id = ? ORDER BY name').all(userId);
const getSaved = (id, userId) => db.prepare('SELECT * FROM saved_reports WHERE id = ? AND user_id = ?').get(id, userId);

/** Emails due scheduled reports as CSV text to their owners (job runner). */
function sendScheduled(R) {
  const mailer = require('./mailer');
  const due = db.prepare(`SELECT s.*, u.email FROM saved_reports s JOIN users u ON u.id = s.user_id WHERE s.schedule != 'none' AND (s.last_sent_at IS NULL OR
    (s.schedule = 'daily' AND s.last_sent_at <= datetime('now', '-23 hours')) OR (s.schedule = 'weekly' AND s.last_sent_at <= datetime('now', '-7 days', '+1 hour'))
    OR (s.schedule = 'monthly' AND s.last_sent_at <= datetime('now', '-1 month', '+1 hour')))`).all();
  let sent = 0;
  for (const s of due) {
    try {
      const ax = R.accessFor(db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id));
      const result = run(JSON.parse(s.definition_json), ax);
      mailer.queue({ userId: s.user_id, to: s.email, kind: 'scheduled_report', subject: `Report: ${s.name}`, body: `${result.rows.length} row(s).\n\n${toCsv(result).slice(0, 18000)}` });
      db.prepare("UPDATE saved_reports SET last_sent_at = datetime('now') WHERE id = ?").run(s.id);
      sent++;
    } catch { /* a broken definition is skipped; the owner sees it in the app */ }
  }
  return sent;
}

module.exports = { DATASETS, catalog, normalize, run, toCsv, fromQuestion, keywordDefinition, kpis, propertyIdsFor, canReport, save, savedFor, getSaved, sendScheduled };
