'use strict';
// CSV export of any workspace list, with the same filters and search as the
// page, and its custom fields. Rows come from R.list (the person's own access)
// and pass through R.present, so private and owner's-financial fields that
// are hidden from the person are left out of the file too.

const R = require('./resources');
const CF = require('./custom-fields');
const { toCsv } = require('./reports');

const MAX_ROWS = 5000;

function exportCsv(ax, name, query = {}) {
  const def = R.getDef(name);
  const result = R.list(ax, name, query, { max: MAX_ROWS });
  const rows = result.data.map((r) => R.present(ax, name, r));
  // A field goes in the file if the person can see it on at least one row.
  // With no rows, only fields never hidden from anyone.
  const hidden = new Set([...(def.privateFields || []), ...(def.financialFields || [])]);
  const fields = def.fields.filter((f) => (rows.length ? rows.some((r) => f.name in r) : !hidden.has(f.name)));
  const refTitles = new Map();
  const refTitle = (f, v) => {
    if (v === null || v === undefined) return '';
    const key = `${f.ref}:${v}`;
    if (!refTitles.has(key)) {
      let t = '';
      if (f.ref === 'users') t = (require('../db').getUser(v) || {}).display_name || '';
      else { const target = R.get(ax, f.ref, v); const rd = R.getDef(f.ref); t = target && rd ? String(rd.title(target)) : ''; }
      refTitles.set(key, t);
    }
    return refTitles.get(key);
  };
  const label = (f) => f.label.charAt(0).toUpperCase() + f.label.slice(1);
  const columns = [{ key: 'id', label: 'ID' }];
  for (const f of fields) {
    if (f.type === 'ref') {
      columns.push({ key: `${f.name}__title`, label: label(f) });
      columns.push({ key: f.name, label: `${label(f)} ID` });
    } else columns.push({ key: f.name, label: label(f), type: f.type === 'money' ? 'money' : undefined });
  }
  const showPrivate = CF.supports(name) && R.seesPrivate(ax, def);
  const cfDefs = CF.supports(name) ? CF.defsFor(name).filter((d) => showPrivate || !d.is_private) : [];
  for (const d of cfDefs) columns.push({ key: `cf_${d.key}`, label: d.label });
  const cfVals = CF.valuesForMany(name, rows.map((r) => r.id), cfDefs);

  const out = rows.map((r) => {
    const o = { id: r.id };
    for (const f of fields) {
      const v = r[f.name];
      if (f.type === 'ref') { o[`${f.name}__title`] = refTitle(f, v); o[f.name] = v ?? ''; } else if (f.type === 'bool') o[f.name] = v === null || v === undefined ? '' : (v ? 'Yes' : 'No');
      else o[f.name] = v ?? '';
    }
    for (const d of cfDefs) o[`cf_${d.key}`] = CF.csvValue(d, cfVals.get(r.id)?.get(d.id));
    return o;
  });
  return { csv: toCsv({ columns, rows: out }), count: out.length, total: result.total, truncated: result.total > out.length };
}

module.exports = { exportCsv, MAX_ROWS };
