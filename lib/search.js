'use strict';
// Global workspace search. Every result comes from R.list / R.get, so it shows
// exactly what the person could open from the record lists, nothing more.

const R = require('./resources');
const { db } = require('../db');

const ORDER = ['properties', 'units', 'leases', 'residents', 'prospects', 'owners', 'vendors', 'work_orders', 'bills', 'payments',
  'charges', 'tasks', 'announcements', 'inspections', 'assets', 'buildings', 'floor_plans', 'insurance_policies', 'projects', 'bank_accounts', 'gl_accounts'];
const MIN = 2;

function search(ax, query, { perType = 6 } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (q.length < MIN) return { q, groups: [], total: 0, short: q.length > 0 };
  const groups = [];
  for (const name of ORDER) {
    const def = R.getDef(name);
    if (!def || !def.search) continue;
    let res;
    try { res = R.list(ax, name, { q, per_page: perType }); } catch { continue; }
    let rows = res.data;
    let total = res.total;
    if (name === 'leases') {
      // Leases are found by their tenants' names too.
      const like = `%${q}%`;
      const ids = db.prepare(`SELECT DISTINCT lr.lease_id AS id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
        WHERE r.first_name || ' ' || r.last_name LIKE ? OR r.email LIKE ? ORDER BY lr.lease_id DESC LIMIT 50`).all(like, like).map((x) => x.id);
      const seen = new Set(rows.map((x) => x.id));
      for (const id of ids) {
        if (seen.has(id)) continue;
        const row = R.get(ax, 'leases', id);
        if (row) { total++; seen.add(id); if (rows.length < perType) rows = [...rows, row]; }
      }
    }
    if (!total) continue;
    groups.push({ name, label: def.label, def, total, rows, more: `/app/${name}?q=${encodeURIComponent(q)}` });
  }
  return { q, groups, total: groups.reduce((s, g) => s + g.total, 0), short: false };
}

module.exports = { search, ORDER, MIN };
