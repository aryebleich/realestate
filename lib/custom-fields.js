'use strict';
// Custom fields on properties, units, leases, residents and vendors.
//
// Admins define fields (Settings → Custom fields). Values are read and written
// with the record itself: R.create / R.update take `custom_fields: { key: value }`
// and R.present returns them, so the API and the workspace forms follow the
// record's own permissions. Private fields are hidden wherever the record's
// private fields are. A field is archived, never deleted, so its values stay.

const { db } = require('../db');

const RESOURCES = ['properties', 'units', 'leases', 'residents', 'vendors'];
const TYPES = {
  text: 'Short text', long_text: 'Long text', number: 'Number', money: 'Money ($)', date: 'Date',
  select: 'Choice list', checkbox: 'Yes / no', url: 'Web link', email: 'Email', phone: 'Phone',
};
const MAX_PER_RESOURCE = 50;
const supports = (name) => RESOURCES.includes(name);
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------- Definitions ----------

const parse = (d) => (d ? { ...d, options: JSON.parse(d.options || '[]'), required: Boolean(d.required), is_private: Boolean(d.is_private), archived: Boolean(d.archived), in_list: Boolean(d.in_list) } : null);
const defsFor = (resource, { archived = false } = {}) => db.prepare(`SELECT * FROM custom_field_defs WHERE resource = ?${archived ? '' : ' AND archived = 0'} ORDER BY position, id`).all(resource).map(parse);
const getDef = (id) => parse(db.prepare('SELECT * FROM custom_field_defs WHERE id = ?').get(id));

/** A key from a label: "Parking spaces" → parking_spaces. */
const keyFrom = (label) => String(label || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);

function cleanOptions(raw) {
  const list = (Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n|,/)).map((o) => String(o).trim().slice(0, 60)).filter(Boolean);
  return [...new Set(list)].slice(0, 50);
}

/** Adds a field, or changes one (its key and type stay fixed once values may exist). */
function saveDef({ id = null, resource, label, type, options, required, is_private: priv, in_list: inList, help }, userId) {
  const l = String(label || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!l) throw bad('Give the field a name.');
  const flags = { required: required === true || required === '1' || required === 'on' ? 1 : 0, priv: priv === true || priv === '1' || priv === 'on' ? 1 : 0,
    list: inList === true || inList === '1' || inList === 'on' ? 1 : 0 };
  const h = String(help || '').trim().slice(0, 200);
  if (id) {
    const d = getDef(id);
    if (!d) throw bad('Field not found.');
    const opts = d.type === 'select' ? cleanOptions(options) : [];
    if (d.type === 'select' && !opts.length) throw bad('A choice list needs at least one choice.');
    db.prepare("UPDATE custom_field_defs SET label = ?, options = ?, required = ?, is_private = ?, in_list = ?, help = ?, updated_at = datetime('now') WHERE id = ?")
      .run(l, JSON.stringify(opts), flags.required, flags.priv, flags.list, h, id);
    return id;
  }
  if (!supports(resource)) throw bad('Custom fields can be added to properties, units, leases, residents and vendors.');
  if (!TYPES[type]) throw bad('Choose a field type.');
  if (defsFor(resource, { archived: true }).length >= MAX_PER_RESOURCE) throw bad(`Up to ${MAX_PER_RESOURCE} custom fields per record type.`);
  const key = keyFrom(l);
  if (key.length < 2) throw bad('Use a name with at least two letters or digits.');
  if (require('./resources').getDef(resource).fields.some((f) => f.name === key)) throw bad(`"${l}" is already a built-in field.`);
  if (db.prepare('SELECT 1 FROM custom_field_defs WHERE resource = ? AND key = ?').get(resource, key)) throw bad(`There is already a field called "${l}".`);
  const opts = type === 'select' ? cleanOptions(options) : [];
  if (type === 'select' && !opts.length) throw bad('A choice list needs at least one choice.');
  const pos = (db.prepare('SELECT MAX(position) AS p FROM custom_field_defs WHERE resource = ?').get(resource).p ?? -1) + 1;
  return db.prepare(`INSERT INTO custom_field_defs (resource, key, label, type, options, required, is_private, in_list, help, position, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(resource, key, l, type, JSON.stringify(opts), flags.required, flags.priv, flags.list, h, pos, userId).id;
}

function setArchived(id, archived) {
  if (!getDef(id)) throw bad('Field not found.');
  db.prepare("UPDATE custom_field_defs SET archived = ?, updated_at = datetime('now') WHERE id = ?").run(archived ? 1 : 0, id);
}

/** Moves a field up or down in its record type's list. */
function move(id, dir) {
  const d = getDef(id);
  if (!d) throw bad('Field not found.');
  const all = defsFor(d.resource, { archived: true });
  const i = all.findIndex((x) => x.id === id);
  const j = dir === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= all.length) return;
  [all[i], all[j]] = [all[j], all[i]];
  const upd = db.prepare('UPDATE custom_field_defs SET position = ? WHERE id = ?');
  all.forEach((x, k) => upd.run(k, x.id));
}

// ---------- Values ----------

/** Checks and normalises one value; returns null for "empty". */
function coerce(d, raw) {
  if (raw === null || raw === undefined) return null;
  if (d.type === 'checkbox') return raw === true || raw === 1 || ['1', 'on', 'true', 'yes'].includes(String(raw).toLowerCase()) ? '1' : '0';
  const s = String(raw).trim();
  if (!s) return null;
  const fail = (why) => { throw bad(`${d.label}: ${why}`); };
  switch (d.type) {
    case 'text': case 'phone': return s.replace(/\s+/g, ' ').slice(0, d.type === 'phone' ? 40 : 200);
    case 'long_text': return s.slice(0, 5000);
    case 'number': { const n = Number(s.replace(/,/g, '')); if (!Number.isFinite(n) || Math.abs(n) > 1e12) fail('enter a number.'); return String(n); }
    case 'money': { const n = Number(s.replace(/[$,\s]/g, '')); if (!Number.isFinite(n) || Math.abs(n) > 1e10) fail('enter an amount in dollars.'); return String(Math.round(n * 100)); }
    case 'date': if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) fail('enter a date as YYYY-MM-DD.'); return s;
    case 'select': if (!d.options.includes(s)) fail(`choose one of: ${d.options.join(', ')}.`); return s;
    case 'url': { let u; try { u = new URL(s); } catch { fail('enter a full link starting with https://'); } if (!['http:', 'https:'].includes(u.protocol)) fail('only http and https links.'); return u.toString().slice(0, 500); }
    case 'email': if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) fail('enter a valid email.'); return s.slice(0, 200).toLowerCase();
    default: return s.slice(0, 200);
  }
}

/** Typed value for the API: numbers as numbers, money in cents, checkboxes as booleans. */
function typed(d, v) {
  if (v === null || v === undefined) return null;
  if (d.type === 'number') return Number(v);
  if (d.type === 'money') return Number(v);
  if (d.type === 'checkbox') return v === '1';
  return v;
}
/** Text for pages. */
function display(d, v) {
  if (v === null || v === undefined || v === '') return '';
  if (d.type === 'money') return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(v) / 100);
  if (d.type === 'number') return Number(v).toLocaleString('en-US');
  if (d.type === 'checkbox') return v === '1' ? 'Yes' : 'No';
  if (d.type === 'date') return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${v}T00:00:00Z`));
  return v;
}
/** Value to put back in a form input. */
function formValue(d, v) {
  if (v === null || v === undefined) return '';
  if (d.type === 'money') return (Number(v) / 100).toFixed(2);
  return v;
}

const rawValues = (resource, id) => new Map(db.prepare(`SELECT v.field_id, v.value FROM custom_field_values v JOIN custom_field_defs d ON d.id = v.field_id
  WHERE d.resource = ? AND v.record_id = ?`).all(resource, id).map((r) => [r.field_id, r.value]));

/**
 * Validates `custom_fields` input before the record is written. Returns
 * [{ def, value }] to save; throws a ValidationError-like list of messages.
 * creating: required fields must be present.
 */
function prepare(resource, input, { creating = false } = {}) {
  if (!supports(resource)) {
    if (input !== undefined) return { errors: ['custom_fields: this record type has no custom fields.'], writes: [] };
    return { errors: [], writes: [] };
  }
  const defs = defsFor(resource);
  const errors = [];
  const writes = [];
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) return { errors: ['custom_fields: must be an object of field keys and values.'], writes };
  const given = input || {};
  for (const k of Object.keys(given)) if (!defs.some((d) => d.key === k)) errors.push(`custom_fields.${k}: no such custom field.`);
  for (const d of defs) {
    const has = Object.prototype.hasOwnProperty.call(given, d.key);
    if (!has) { if (creating && d.required) errors.push(`${d.label}: required.`); continue; }
    try {
      const v = coerce(d, given[d.key]);
      if (v === null && d.required) errors.push(`${d.label}: required.`);
      else writes.push({ def: d, value: v });
    } catch (e) { errors.push(e.message); }
  }
  return { errors, writes };
}

/** Saves prepared values for a record (inside the caller's transaction). */
function write(resource, id, writes, userId) {
  const upsert = db.prepare(`INSERT INTO custom_field_values (field_id, record_id, value, updated_by) VALUES (?, ?, ?, ?)
    ON CONFLICT (field_id, record_id) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')
    WHERE custom_field_values.value IS NOT excluded.value`);
  const del = db.prepare('DELETE FROM custom_field_values WHERE field_id = ? AND record_id = ?');
  for (const { def, value } of writes) {
    if (value === null) del.run(def.id, id);
    else upsert.run(def.id, id, value, userId);
  }
}

/** { key: typedValue } for the API; showPrivate false hides private fields. */
function valuesFor(resource, id, { showPrivate = true } = {}) {
  if (!supports(resource)) return undefined;
  const raw = rawValues(resource, id);
  const out = {};
  for (const d of defsFor(resource)) if (showPrivate || !d.is_private) out[d.key] = typed(d, raw.get(d.id) ?? null);
  return out;
}
/** [{ def, value, text, form }] for pages. */
function rowsFor(resource, id, { showPrivate = true } = {}) {
  if (!supports(resource)) return [];
  const raw = id ? rawValues(resource, id) : new Map();
  return defsFor(resource).filter((d) => showPrivate || !d.is_private).map((d) => {
    const v = raw.get(d.id) ?? null;
    return { def: d, value: v, text: display(d, v), form: formValue(d, v) };
  });
}

/** Form fields named cf_<key> to the `custom_fields` object. Unchecked boxes are '0'. */
function fromForm(resource, body) {
  if (!supports(resource)) return undefined;
  const out = {};
  for (const d of defsFor(resource)) {
    const name = `cf_${d.key}`;
    if (d.type === 'checkbox') out[d.key] = body[`${name}__present`] !== undefined ? (body[name] ?? '0') : undefined;
    else if (body[name] !== undefined) out[d.key] = body[name];
    if (out[d.key] === undefined) delete out[d.key];
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------- Lists: columns, filters, search, export ----------

const TEXTLIKE = ['text', 'long_text', 'email', 'phone', 'url', 'select'];
const visibleDefs = (resource, showPrivate) => (supports(resource) ? defsFor(resource).filter((d) => showPrivate || !d.is_private) : []);

/** Fields shown as list columns. */
const listColumns = (resource, showPrivate) => visibleDefs(resource, showPrivate).filter((d) => d.in_list);

/** Fields offered as list filters: choice lists and yes / no. */
const filterable = (resource, showPrivate) => visibleDefs(resource, showPrivate).filter((d) => ['select', 'checkbox'].includes(d.type));

/** Map of record id -> Map(field id -> raw value) for a page of records. */
function valuesForMany(resource, ids, defs) {
  const out = new Map(ids.map((id) => [id, new Map()]));
  if (!ids.length || !defs.length) return out;
  const rows = db.prepare(`SELECT record_id, field_id, value FROM custom_field_values
    WHERE field_id IN (${defs.map(() => '?').join(',')}) AND record_id IN (${ids.map(() => '?').join(',')})`).all(...defs.map((d) => d.id), ...ids);
  for (const r of rows) out.get(r.record_id)?.set(r.field_id, r.value);
  return out;
}

/**
 * SQL for ?cf_<key>=value filters on a list (alias.id is the record id).
 * Choice lists, yes / no, numbers, money and dates match exactly; text
 * matches anywhere in the value. Throws on a value the field cannot hold.
 */
function filterSql(resource, alias, query, showPrivate) {
  const where = []; const params = [];
  for (const d of visibleDefs(resource, showPrivate)) {
    const raw = query[`cf_${d.key}`];
    if (raw === undefined || raw === '' || Array.isArray(raw)) continue;
    if (['text', 'long_text', 'email', 'phone', 'url'].includes(d.type)) {
      where.push(`${alias}.id IN (SELECT record_id FROM custom_field_values WHERE field_id = ? AND value LIKE ?)`);
      params.push(d.id, `%${String(raw).slice(0, 100)}%`);
    } else if (d.type === 'checkbox' && coerce(d, raw) === '0') {
      where.push(`${alias}.id NOT IN (SELECT record_id FROM custom_field_values WHERE field_id = ? AND value = '1')`); // unset counts as no
      params.push(d.id);
    } else {
      where.push(`${alias}.id IN (SELECT record_id FROM custom_field_values WHERE field_id = ? AND value = ?)`);
      params.push(d.id, coerce(d, raw));
    }
  }
  return { where, params };
}

/** SQL (or null) matching records whose text-like custom fields contain q. */
function searchSql(resource, alias, q, showPrivate) {
  const ids = visibleDefs(resource, showPrivate).filter((d) => TEXTLIKE.includes(d.type)).map((d) => d.id);
  if (!ids.length) return null;
  return { sql: `${alias}.id IN (SELECT record_id FROM custom_field_values WHERE field_id IN (${ids.map(() => '?').join(',')}) AND value LIKE ?)`,
    params: [...ids, `%${String(q).slice(0, 100)}%`] };
}

/** Value for a CSV cell: money in dollars, yes / no, the rest as stored. */
function csvValue(d, v) {
  if (v === null || v === undefined) return '';
  if (d.type === 'money') return (Number(v) / 100).toFixed(2);
  if (d.type === 'checkbox') return v === '1' ? 'Yes' : 'No';
  return v;
}

const usage = (id) => db.prepare('SELECT COUNT(*) AS n FROM custom_field_values WHERE field_id = ?').get(id).n;

module.exports = {
  listColumns, filterable, valuesForMany, filterSql, searchSql, csvValue,
  RESOURCES, TYPES, MAX_PER_RESOURCE, supports, keyFrom, cleanOptions,
  defsFor, getDef, saveDef, setArchived, move, coerce, typed, display, formValue,
  prepare, write, valuesFor, rowsFor, fromForm, usage,
};
