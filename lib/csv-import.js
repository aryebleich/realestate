'use strict';
// Import properties and units from a spreadsheet (CSV).
//
// Columns are matched by the names the list export writes ("Unit #",
// "Market rent", "Property", "Property ID") or by field keys
// (unit_number), case and punctuation ignored, and extra fields by their
// name or key. A row with an ID updates that record; a row without one
// creates a record. Blank cells are left out (on an update they keep the
// value). Every row goes through R.create / R.update with the person's own
// access, inside one transaction: the preview runs it and rolls it back, the
// import runs it again and keeps it only if every row passes.

const { db } = require('../db');
const R = require('./resources');
const CF = require('./custom-fields');

const TYPES = ['properties', 'units'];
const MAX_ROWS = 2000;
const MAX_BYTES = 2 * 1024 * 1024;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9#]+/g, '');
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

/** RFC 4180 CSV: quotes, doubled quotes, commas and line breaks inside quotes, CRLF, a leading BOM. */
function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i += 1; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (q) throw bad('The file has a quote (") that is never closed.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** Which column feeds which field. */
function mapColumns(name, header, showPrivate) {
  const def = R.getDef(name);
  const byKey = new Map();
  const add = (k, target) => { if (k && !byKey.has(k)) byKey.set(k, target); };
  add('id', { kind: 'id' });
  for (const f of def.fields) {
    if (f.readonly) continue;
    if (f.type === 'ref') {
      add(norm(f.label), { kind: 'refTitle', field: f });
      add(norm(`${f.label} id`), { kind: 'field', field: f });
      add(norm(f.name), { kind: 'field', field: f });
      add(norm(f.name.replace(/_id$/, '')), { kind: 'refTitle', field: f });
    } else {
      add(norm(f.label), { kind: 'field', field: f });
      add(norm(f.name), { kind: 'field', field: f });
    }
  }
  for (const d of CF.supports(name) ? CF.defsFor(name).filter((x) => showPrivate || !x.is_private) : []) {
    add(norm(d.label), { kind: 'cf', def: d });
    add(norm(d.key), { kind: 'cf', def: d });
  }
  const used = new Set();
  const columns = header.map((h, i) => {
    const t = byKey.get(norm(h));
    const sig = t && (t.kind === 'cf' ? `cf:${t.def.key}` : t.kind === 'id' ? 'id' : `${t.kind}:${t.field.name}`);
    if (!t || used.has(sig)) return { index: i, header: h, ignored: true };
    used.add(sig);
    return { index: i, header: h, ...t };
  });
  return columns;
}

/** Spreadsheet-friendly values: "Single family" for an enum, 3/1/2027 for a date, yes / no. */
function cellValue(f, raw) {
  const v = raw.trim();
  if (f.type === 'enum') return f.values.find((x) => norm(x) === norm(v)) || v;
  if (f.type === 'date') {
    const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : v;
  }
  if (f.type === 'bool') return ['yes', 'y', 'true', '1', 'on'].includes(v.toLowerCase()) ? '1' : ['no', 'n', 'false', '0', 'off'].includes(v.toLowerCase()) ? '0' : v;
  if (['int', 'decimal'].includes(f.type)) return v.replace(/,/g, '');
  return v;
}

function findProperty(ax, title) {
  const rows = R.list(ax, 'properties', { q: title }, { max: 50 }).data.filter((p) => p.name.trim().toLowerCase() === title.trim().toLowerCase());
  if (rows.length === 1) return rows[0].id;
  throw bad(rows.length ? `more than one property is called "${title}"; add a Property ID column` : `no property called "${title}" that you can manage`);
}

function findByTitle(ax, f, title, propertyId) {
  const target = R.getDef(f.ref);
  const rows = R.list(ax, f.ref, { ...(propertyId ? { property_id: propertyId } : {}) }, { max: 500 }).data
    .filter((r) => String(target.title(r)).trim().toLowerCase() === title.trim().toLowerCase());
  if (rows.length === 1) return rows[0].id;
  throw bad(rows.length ? `more than one ${target.singular.toLowerCase()} is called "${title}"` : `no ${target.singular.toLowerCase()} called "${title}" at this property`);
}

/**
 * Runs the import. commit false: checks every row and undoes everything.
 * Returns { columns, ignored, rows: [{ line, action, label, errors }], errorCount, created, updated }.
 */
function run(ax, name, text, { commit = false } = {}) {
  if (!TYPES.includes(name)) throw bad('Import properties or units.');
  if (Buffer.byteLength(String(text || '')) > MAX_BYTES) throw bad('The file is larger than 2 MB. Split it into smaller files.');
  const table = parseCsv(text);
  if (table.length < 2) throw bad('The file needs a header row and at least one row of data.');
  if (table.length - 1 > MAX_ROWS) throw bad(`Up to ${MAX_ROWS} rows per file. This one has ${table.length - 1}.`);
  const def = R.getDef(name);
  const columns = mapColumns(name, table[0], R.seesPrivate(ax, def));
  if (!columns.some((c) => !c.ignored && c.kind !== 'id')) throw bad('None of the columns match. Download the template to see the column names.');
  const out = [];
  const seen = new Set();
  let created = 0; let updated = 0;
  db.exec('SAVEPOINT csv_import');
  try {
    table.slice(1).forEach((cells, i) => {
      const line = i + 2;
      const errors = [];
      const input = {}; const cf = {}; let rid = null; const titles = [];
      for (const c of columns) {
        if (c.ignored) continue;
        const raw = cells[c.index] ?? '';
        if (raw.trim() === '') continue;
        if (c.kind === 'id') { rid = Number(raw.trim()); if (!Number.isInteger(rid) || rid < 1) errors.push(`ID "${raw}" is not a record number.`); } else if (c.kind === 'cf') cf[c.def.key] = raw.trim();
        else if (c.kind === 'refTitle') titles.push([c.field, raw.trim()]);
        else input[c.field.name] = cellValue(c.field, raw);
      }
      // Linked records by name, unless their ID column was given.
      try {
        const pt = titles.find(([f]) => f.name === 'property_id');
        if (pt && input.property_id === undefined) input.property_id = String(findProperty(ax, pt[1]));
      } catch (e) { errors.push(`Property: ${e.message}.`); }
      for (const [f, t] of titles) {
        if (f.name === 'property_id' || input[f.name] !== undefined) continue;
        try {
          const pid = Number(input.property_id) || (rid ? (db.prepare(`SELECT property_id FROM ${name} WHERE id = ?`).get(rid) || {}).property_id : null);
          input[f.name] = String(findByTitle(ax, f, t, pid));
        } catch (e) { errors.push(`${f.label.charAt(0).toUpperCase() + f.label.slice(1)}: ${e.message}.`); }
      }
      if (Object.keys(cf).length) input.custom_fields = cf;
      const label = name === 'units' ? `Unit ${input.unit_number || '?'}` : (input.name || '?');
      // The same record twice in one file, or one that already exists.
      if (!rid && !errors.length) {
        const key = name === 'units' ? `${input.property_id}|${String(input.unit_number || '').trim().toLowerCase()}` : `${String(input.name || '').trim().toLowerCase()}|${String(input.address_line1 || '').trim().toLowerCase()}`;
        if (seen.has(key)) errors.push('The same record appears twice in this file.');
        seen.add(key);
        const dup = name === 'units'
          ? db.prepare('SELECT id FROM units WHERE property_id = ? AND lower(trim(unit_number)) = ?').get(Number(input.property_id) || 0, String(input.unit_number || '').trim().toLowerCase())
          : db.prepare('SELECT id FROM properties WHERE lower(trim(name)) = ? AND lower(trim(address_line1)) = ?').get(String(input.name || '').trim().toLowerCase(), String(input.address_line1 || '').trim().toLowerCase());
        if (dup) errors.push(`Already exists (ID ${dup.id}). Put the ID in an ID column to update it.`);
      }
      let action = rid ? 'update' : 'create';
      if (!errors.length) {
        try {
          if (rid) {
            const { property_id: _immutable, ...changes } = input; // a unit cannot move to another property
            if (name === 'units' && input.property_id !== undefined) {
              const cur = R.get(ax, 'units', rid);
              if (cur && Number(input.property_id) !== cur.property_id) errors.push('A unit cannot move to another property.');
            }
            if (!errors.length) {
              const res = R.update(ax, name, rid, name === 'units' ? changes : input, { source: 'form' });
              if (!res) errors.push(`No ${def.singular.toLowerCase()} with ID ${rid} that you can open.`); else updated += 1;
            }
          } else { R.create(ax, name, input, { source: 'form' }); created += 1; }
        } catch (e) {
          if (e instanceof R.ValidationError) errors.push(...e.errors);
          else if (e.status === 403 || e.status === 400) errors.push(e.message);
          else throw e;
        }
      }
      if (errors.length) action = 'error';
      out.push({ line, action, label, id: rid, errors });
    });
    const errorCount = out.filter((r) => r.errors.length).length;
    if (commit && !errorCount) db.exec('RELEASE csv_import');
    else { db.exec('ROLLBACK TO csv_import'); db.exec('RELEASE csv_import'); }
    return {
      columns: columns.filter((c) => !c.ignored).map((c) => c.header),
      ignored: columns.filter((c) => c.ignored && c.header.trim()).map((c) => c.header),
      rows: out, errorCount, created, updated, committed: commit && !errorCount,
    };
  } catch (e) {
    db.exec('ROLLBACK TO csv_import'); db.exec('RELEASE csv_import');
    throw e;
  }
}

/** A header row (and one example row) for a blank file. */
function template(ax, name) {
  if (!TYPES.includes(name)) throw bad('Import properties or units.');
  const def = R.getDef(name);
  const writable = R.writableFields(ax, def, null);
  const cols = [];
  for (const f of writable) {
    const l = f.label.charAt(0).toUpperCase() + f.label.slice(1);
    cols.push(l); // linked records by name: Property, Building, Floor plan
  }
  for (const d of CF.supports(name) ? CF.defsFor(name).filter((x) => R.seesPrivate(ax, def) || !x.is_private) : []) cols.push(d.label);
  const ex = name === 'units'
    ? { Property: 'Maple Row Apartments', 'Unit #': '101', Bedrooms: '2', Bathrooms: '1', 'Area (sq ft)': '850', 'Market rent': '1350.00', Status: 'vacant' }
    : { Name: 'Maple Row Apartments', Type: 'multifamily', Address: '12 Maple Row', City: 'Dayton', State: 'OH', 'ZIP / postal code': '45402', Country: 'US' };
  const q = (v) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${cols.map(q).join(',')}\r\n${cols.map((c) => q(ex[c] || '')).join(',')}\r\n`;
}

// ------------------------------------------------------------------ batches
function saveBatch(userId, name, fileName, text, rowCount) {
  return db.prepare('INSERT INTO import_batches (user_id, resource, file_name, csv_text, row_count) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .get(userId, name, String(fileName || '').slice(0, 200), text, rowCount).id;
}
const getBatch = (id, userId) => db.prepare('SELECT * FROM import_batches WHERE id = ? AND user_id = ?').get(id, userId);
function markImported(id, created, updated) {
  db.prepare("UPDATE import_batches SET status = 'imported', created_count = ?, updated_count = ?, imported_at = datetime('now'), csv_text = '' WHERE id = ?").run(created, updated, id);
}
/** Daily: previews never imported are removed after two days. */
const purge = () => `${db.prepare("DELETE FROM import_batches WHERE status = 'previewed' AND created_at < datetime('now', '-2 days')").run().changes} old previews removed`;

module.exports = { TYPES, MAX_ROWS, MAX_BYTES, parseCsv, mapColumns, run, template, saveBatch, getBatch, markImported, purge };
