'use strict';
// Property-management resources: schema, validation and access policy in one
// place, used by both the REST API (/api/v1) and the workspace UI (/app).
//
// ACCESS MODEL
//   Platform role (users.role): 'admin' sees and changes everything.
//   Granted roles (user_roles), each limited by an explicit link:
//     property_manager  properties they are assigned to (property_staff)
//     owner             properties their owner record holds a share of (read-only)
//     vendor            work orders assigned to their vendor record
//     resident          their own leases, unit, payments, shared documents,
//                       and the work orders they submitted
//   Anything not granted is invisible: list queries are filtered in SQL, and
//   single records outside the scope answer 404.

const store = require('../db');
const { db } = store;

// ---------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------
const ROLES = ['property_manager', 'owner', 'vendor', 'resident'];

const ROLE_DEFS = require('./roles');

/** The staff role of a user with the property_manager grant (built-in Property manager when none is set). */
function staffRoleFor(userId) {
  const row = db.prepare(`SELECT sr.id, sr.key, sr.name, sr.permissions, usr.all_properties FROM user_staff_roles usr
    JOIN staff_roles sr ON sr.id = usr.role_id WHERE usr.user_id = ?`).get(userId)
    || db.prepare('SELECT id, key, name, permissions, 0 AS all_properties FROM staff_roles WHERE key = ?').get(ROLE_DEFS.DEFAULT_KEY);
  if (!row) return { id: null, key: ROLE_DEFS.DEFAULT_KEY, name: 'Property manager', perms: ROLE_DEFS.normalize(ROLE_DEFS.BUILT_IN[0].permissions), allProperties: false };
  return { id: row.id, key: row.key, name: row.name, perms: ROLE_DEFS.normalize(JSON.parse(row.permissions)), allProperties: Boolean(row.all_properties) };
}

function accessFor(user) {
  if (!user) return null;
  const roles = new Set(db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(user.id).map((r) => r.role));
  const isAdmin = user.role === 'admin';
  const staff = !isAdmin && roles.has('property_manager') ? staffRoleFor(user.id) : null;
  return {
    user,
    userId: user.id,
    isAdmin,
    roles,
    staff,
    has: (role) => isAdmin || roles.has(role),
    /** 'edit' | 'view' | 'none' for a staff section (admins: edit; non-staff: none). */
    level: (section) => (isAdmin ? 'edit' : staff ? staff.perms[section] || 'none' : 'none'),
  };
}

/**
 * The access to use for one section: the same access when the staff role
 * allows `need` there, otherwise the person's access without their staff
 * powers (so any resident, owner or vendor access they have still applies).
 */
function gate(ax, section, need = 'view') {
  if (!ax || ax.isAdmin || !ax.staff || !section) return ax;
  if (ROLE_DEFS.rank(ax.staff.perms[section]) >= ROLE_DEFS.rank(need)) return ax;
  if (!ax.withoutStaff) {
    const roles = new Set([...ax.roles].filter((r) => r !== 'property_manager'));
    ax.withoutStaff = { ...ax, roles, staff: null, has: (role) => roles.has(role), level: () => 'none' };
  }
  return ax.withoutStaff;
}

function grantRole(userId, role) {
  if (!ROLES.includes(role)) throw new Error(`unknown role: ${role}`);
  db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)').run(userId, role);
}

function revokeRole(userId, role) {
  db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role = ?').run(userId, role);
}

const emailVerified = (userId) => Boolean(db.prepare('SELECT email_verified_at FROM users WHERE id = ?').get(userId)?.email_verified_at);

/**
 * Links owner / resident / vendor records that carry this (Google-verified)
 * email to the user and grants the matching role. Called at sign-in.
 */
function linkPeopleByEmail(userId, email) {
  const linked = [];
  if (!emailVerified(userId)) return linked;
  for (const [table, role] of [['owners', 'owner'], ['residents', 'resident'], ['vendors', 'vendor']]) {
    const res = db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL AND email != '' AND email = ?`).run(userId, email);
    const has = db.prepare(`SELECT 1 FROM ${table} WHERE user_id = ? LIMIT 1`).get(userId);
    if (res.changes > 0 || has) {
      grantRole(userId, role);
      linked.push(role);
    }
  }
  return linked;
}

// ---------------------------------------------------------------------------
// Scope building blocks (SQL fragments + params)
// ---------------------------------------------------------------------------
const TRUE = { sql: '1', params: [] };
const FALSE = { sql: '0', params: [] };

const MANAGED = 'SELECT property_id FROM property_staff WHERE user_id = ?';
const OWNED = `SELECT po.property_id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ?`;
const MY_LEASES = `SELECT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?`;
const MY_UNITS = `SELECT unit_id FROM leases WHERE id IN (${MY_LEASES})`;
const MY_CURRENT_UNITS = `SELECT unit_id FROM leases WHERE id IN (${MY_LEASES}) AND status IN ('pending_signature', 'active', 'notice')`;
const MY_VENDORS = 'SELECT id FROM vendors WHERE user_id = ?';

function any(...clauses) {
  const parts = clauses.filter(Boolean);
  if (parts.some((c) => c === TRUE)) return TRUE;
  const real = parts.filter((c) => c !== FALSE);
  if (real.length === 0) return FALSE;
  return { sql: `(${real.map((c) => c.sql).join(' OR ')})`, params: real.flatMap((c) => c.params) };
}

/** Rows whose property (SQL expression P) the user manages and/or owns. */
function byProperty(ax, P, { owners = true } = {}) {
  if (ax.isAdmin) return TRUE;
  return any(
    ax.roles.has('property_manager') && { sql: `${P} IN (${MANAGED})`, params: [ax.userId] },
    owners && ax.roles.has('owner') && { sql: `${P} IN (${OWNED})`, params: [ax.userId] }
  );
}

function manages(ax, propertyId, section = null) {
  if (!ax) return false;
  if (section) ax = gate(ax, section, 'edit');
  if (ax.isAdmin) return true;
  if (!ax.roles.has('property_manager') || !Number.isInteger(propertyId)) return false;
  return Boolean(db.prepare('SELECT 1 FROM property_staff WHERE user_id = ? AND property_id = ?').get(ax.userId, propertyId));
}

const one = (sql, ...p) => db.prepare(sql).get(...p);
const unitProperty = (id) => one('SELECT property_id FROM units WHERE id = ?', id)?.property_id;
const leaseProperty = (id) => one('SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?', id)?.property_id;

// ---------------------------------------------------------------------------
// Field types and validation
// ---------------------------------------------------------------------------
const ENUMS = {
  property_type: ['residential', 'multifamily', 'single_family', 'commercial', 'mixed_use', 'hoa', 'student', 'short_term'],
  unit_status: ['vacant', 'occupied', 'notice', 'make_ready', 'offline'],
  entity_type: ['individual', 'llc', 'corporation', 'partnership', 'trust', 'other'],
  lease_status: ['draft', 'pending_signature', 'active', 'notice', 'ended', 'cancelled'],
  lease_role: ['primary', 'co_tenant', 'occupant', 'cosigner', 'guarantor'],
  trade: ['general', 'plumbing', 'electrical', 'hvac', 'appliance', 'roofing', 'landscaping', 'cleaning', 'pest', 'painting', 'locksmith', 'other'],
  priority: ['low', 'normal', 'high', 'emergency'],
  wo_status: ['new', 'assigned', 'in_progress', 'on_hold', 'completed', 'cancelled'],
  pay_method: ['ach', 'card', 'check', 'cash', 'money_order', 'other'],
  pay_status: ['pending', 'succeeded', 'failed', 'refunded', 'voided'],
  utility_payer: ['tenant', 'owner', 'not_applicable'],
  lease_type: ['residential_fixed', 'month_to_month', 'gross', 'modified_gross', 'nnn', 'percentage'],
};

const f = (name, type, opts = {}) => ({ name, type, label: opts.label || name.replace(/_cents$/, '').replace(/_id$/, '').replace(/_/g, ' '), ...opts });

class ValidationError extends Error {
  constructor(errors) {
    super(errors.join(' '));
    this.errors = errors;
    this.status = 400;
  }
}

/** Parses "1,234.56" / "$1234" / 1234.5 into integer cents without float error. */
function dollarsToCents(v) {
  const s = String(v).replace(/[$,\s]/g, '');
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return NaN;
  const cents = Number(m[2]) * 100 + Number((m[3] || '').padEnd(2, '0'));
  return m[1] ? -cents : cents;
}

function coerce(field, raw, source) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return field.type === 'bool' ? 0 : null;
  const v = typeof raw === 'string' ? raw.trim() : raw;
  switch (field.type) {
    case 'string': case 'text': case 'email': case 'enum':
      if (typeof v !== 'string' && typeof v !== 'number') throw new Error('must be text');
      return String(v);
    case 'int': case 'ref': {
      const n = typeof v === 'number' ? v : /^-?\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isSafeInteger(n)) throw new Error('must be a whole number');
      return n;
    }
    case 'decimal': {
      const n = typeof v === 'number' ? v : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
      if (!Number.isFinite(n)) throw new Error('must be a number');
      return n;
    }
    case 'money': {
      // API: integer cents. Forms: dollars ("1,250.00").
      const n = source === 'form' ? dollarsToCents(v) : typeof v === 'number' ? v : /^-?\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isSafeInteger(n)) throw new Error(source === 'form' ? 'must be an amount like 1250.00' : 'must be integer cents');
      return n;
    }
    case 'date':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
        throw new Error('must be a date (YYYY-MM-DD)');
      }
      return v;
    case 'bool':
      if ([true, 1, '1', 'true', 'on', 'yes'].includes(v)) return 1;
      if ([false, 0, '0', 'false', 'off', 'no'].includes(v)) return 0;
      throw new Error('must be true or false');
    default:
      throw new Error('unsupported');
  }
}

function checkField(field, v) {
  if (v === null) return;
  if (['string', 'text', 'email', 'enum'].includes(field.type)) {
    const max = field.max || (field.type === 'text' ? 10000 : 200);
    if (v.length > max) throw new Error(`must be at most ${max} characters`);
    if (field.type === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('must be an email address');
    if (field.type === 'enum' && !field.values.includes(v)) throw new Error(`must be one of: ${field.values.join(', ')}`);
    if (field.pattern && v && !field.pattern.test(v)) throw new Error(field.patternMessage || 'has an invalid format');
  }
  if (['int', 'decimal', 'money'].includes(field.type)) {
    const min = field.min ?? 0;
    if (v < min) throw new Error(`must be at least ${field.type === 'money' ? (min / 100).toFixed(2) : min}`);
    if (field.max !== undefined && v > field.max) throw new Error(`must be at most ${field.max}`);
  }
}

/**
 * Validates input for create (all required fields) or update (partial).
 * Unknown or non-writable fields are rejected, never silently dropped.
 */
function validate(def, input, { partial = false, source = 'api', writable } = {}) {
  const errors = [];
  const out = {};
  const allowed = new Set((writable || def.fields.filter((x) => !x.readonly)).map((x) => (typeof x === 'string' ? x : x.name)));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError(['Body must be an object.']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) errors.push(`${key}: is not a field you can set.`);
  }
  for (const field of def.fields) {
    if (!allowed.has(field.name)) continue;
    try {
      const v = coerce(field, input[field.name], source);
      if (v === undefined) {
        if (!partial && field.required && field.default === undefined) errors.push(`${field.label}: is required.`);
        continue;
      }
      if (v === null && field.required) throw new Error('is required');
      checkField(field, v);
      out[field.name] = v;
    } catch (err) {
      errors.push(`${field.label}: ${err.message}.`);
    }
  }
  if (errors.length) throw new ValidationError(errors);
  return out;
}

// ---------------------------------------------------------------------------
// Resource definitions
// ---------------------------------------------------------------------------
const managerOrAdmin = (ax) => ax.isAdmin || ax.roles.has('property_manager');

const RESOURCES = {
  properties: {
    label: 'Properties', singular: 'Property', title: (r) => r.name,
    fields: [
      f('name', 'string', { required: true, max: 120 }),
      f('property_type', 'enum', { values: ENUMS.property_type, default: 'residential', label: 'type' }),
      f('address_line1', 'string', { required: true, max: 200, label: 'address' }),
      f('address_line2', 'string', { max: 200, label: 'address line 2' }),
      f('city', 'string', { required: true, max: 100 }),
      f('state', 'string', { max: 50 }),
      f('postal_code', 'string', { max: 20, label: 'ZIP / postal code' }),
      f('country', 'string', { max: 2, default: 'US', pattern: /^[A-Z]{2}$/, patternMessage: 'use a 2-letter code like US' }),
      f('year_built', 'int', { min: 1600, max: 2100 }),
      f('portfolio', 'string', { max: 120, label: 'portfolio / entity group' }),
      f('management_fee_pct', 'decimal', { max: 100, default: 0, label: 'management fee (% of collections)' }),
      f('late_fee_grace_days', 'int', { max: 60, default: 5, label: 'late fee grace days' }),
      f('late_fee_cents', 'money', { default: 0, label: 'late fee (flat)' }),
      f('late_fee_pct', 'decimal', { max: 100, default: 0, label: 'late fee (% of rent)' }),
      f('reserve_cents', 'money', { default: 0, label: 'operating reserve kept from distributions' }),
      f('books_owner_id', 'ref', { ref: 'owners', label: 'books kept by (legal entity)', section: 'Ownership & value' }),
      f('purchase_price_cents', 'money', { label: 'purchase price', section: 'Ownership & value' }),
      f('purchase_date', 'date', { label: 'purchase date', section: 'Ownership & value' }),
      f('estimated_value_cents', 'money', { label: 'estimated current value', section: 'Ownership & value' }),
      f('mortgage_lender', 'string', { max: 120, label: 'mortgage lender', section: 'Mortgage' }),
      f('mortgage_balance_cents', 'money', { label: 'loan balance', section: 'Mortgage' }),
      f('mortgage_payment_cents', 'money', { label: 'monthly payment', section: 'Mortgage' }),
      f('mortgage_rate_pct', 'decimal', { max: 100, label: 'interest rate (%)', section: 'Mortgage' }),
      f('property_tax_annual_cents', 'money', { label: 'property tax (per year)', section: 'Tax & insurance' }),
      f('property_tax_due_on', 'date', { label: 'next tax payment due', section: 'Tax & insurance' }),
      f('insurance_carrier', 'string', { max: 120, label: 'insurance company', section: 'Tax & insurance' }),
      f('insurance_policy_number', 'string', { max: 80, label: 'policy number', section: 'Tax & insurance' }),
      f('insurance_premium_annual_cents', 'money', { label: 'insurance premium (per year)', section: 'Tax & insurance' }),
      f('insurance_renews_on', 'date', { label: 'insurance renews on', section: 'Tax & insurance' }),
      f('hoa_name', 'string', { max: 120, label: 'HOA / association', section: 'HOA & utilities' }),
      f('hoa_fee_monthly_cents', 'money', { label: 'HOA fee (per month)', section: 'HOA & utilities' }),
      f('water_paid_by', 'enum', { values: ENUMS.utility_payer, label: 'water paid by', section: 'HOA & utilities' }),
      f('electric_paid_by', 'enum', { values: ENUMS.utility_payer, label: 'electric paid by', section: 'HOA & utilities' }),
      f('gas_paid_by', 'enum', { values: ENUMS.utility_payer, label: 'gas paid by', section: 'HOA & utilities' }),
      f('trash_paid_by', 'enum', { values: ENUMS.utility_payer, label: 'trash paid by', section: 'HOA & utilities' }),
      f('parking', 'string', { max: 200, label: 'parking', section: 'HOA & utilities' }),
      f('notes', 'text', { section: 'Notes' }),
    ],
    list: ['name', 'property_type', 'city', 'state'],
    search: ['name', 'address_line1', 'city'],
    propertyOf: (r) => r.id,
    // Residents and vendors see the properties they live at or work on (minus internal notes).
    read: (ax, a) => any(byProperty(ax, `${a}.id`),
      ax.roles.has('resident') && { sql: `${a}.id IN (SELECT property_id FROM units WHERE id IN (${MY_UNITS}))`, params: [ax.userId] },
      ax.roles.has('vendor') && { sql: `${a}.id IN (SELECT property_id FROM work_orders WHERE vendor_id IN (${MY_VENDORS}))`, params: [ax.userId] }),
    // Residents and vendors see only the building's public facts, never its finances.
    // The owner's own numbers: hidden from staff unless their role includes owner's financials.
    financialFields: ['purchase_price_cents', 'purchase_date', 'estimated_value_cents', 'mortgage_lender', 'mortgage_balance_cents',
      'mortgage_payment_cents', 'mortgage_rate_pct', 'property_tax_annual_cents', 'insurance_premium_annual_cents'],
    privateFields: ['notes', 'books_owner_id', 'purchase_price_cents', 'purchase_date', 'estimated_value_cents', 'mortgage_lender', 'mortgage_balance_cents',
      'mortgage_payment_cents', 'mortgage_rate_pct', 'property_tax_annual_cents', 'property_tax_due_on', 'insurance_carrier', 'insurance_policy_number',
      'insurance_premium_annual_cents', 'insurance_renews_on', 'hoa_fee_monthly_cents', 'management_fee_pct', 'reserve_cents'],
    canCreate: (ax) => managerOrAdmin(ax),
    canUpdate: (ax, row) => manages(ax, row.id),
    canDelete: (ax) => ax.isAdmin,
    rules: (d, ax, row) => (row && Number(d.books_owner_id) === row.books_owner_id ? [] : require('./books').propertyRule(d, row)),
    // The mortgage fields and the property's loans stay in step (lib/loans).
    beforeWrite: (data, row) => { require('./loans').guardProperty(data, row); require('./property-costs').guardProperty(data, row); },
    afterUpdate: (ax, row, before) => { require('./loans').fromProperty(row.id, before, ax); require('./property-costs').fromProperty(row.id, before, ax); },
    afterCreate: (ax, id) => {
      require('./loans').fromProperty(id, null, ax);
      require('./property-costs').fromProperty(id, null, ax);
      if (!ax.isAdmin) db.prepare('INSERT OR IGNORE INTO property_staff (property_id, user_id) VALUES (?, ?)').run(id, ax.userId);
      // Staff assigned to all properties get each new one too.
      db.prepare('INSERT OR IGNORE INTO property_staff (property_id, user_id) SELECT ?, user_id FROM user_staff_roles WHERE all_properties = 1').run(id);
    },
    children: [['buildings', 'property_id'], ['units', 'property_id'], ['floor_plans', 'property_id'], ['work_orders', 'property_id'], ['assets', 'property_id'], ['loans', 'property_id'], ['property_taxes', 'property_id'], ['property_policies', 'property_id'], ['announcements', 'property_id']],
  },

  buildings: {
    label: 'Buildings', singular: 'Building', title: (r) => r.name,
    fields: [
      f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
      f('name', 'string', { required: true, max: 120 }),
      f('floors', 'int', { max: 300 }),
      f('year_built', 'int', { min: 1600, max: 2100 }),
    ],
    list: ['name', 'property_id', 'floors'],
    search: ['name'],
    propertyOf: (r) => r.property_id,
    read: (ax, a) => byProperty(ax, `${a}.property_id`),
  },

  floor_plans: {
    label: 'Floor plans', singular: 'Floor plan', title: (r) => r.name,
    fields: [
      f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
      f('name', 'string', { required: true, max: 120 }),
      f('bedrooms', 'int', { max: 50, default: 0 }),
      f('bathrooms', 'decimal', { max: 50, default: 0 }),
      f('area_sqft', 'int', { label: 'area (sq ft)' }),
      f('base_rent_cents', 'money', { label: 'base rent' }),
      f('description', 'text'),
    ],
    list: ['name', 'property_id', 'bedrooms', 'bathrooms', 'base_rent_cents'],
    search: ['name'],
    propertyOf: (r) => r.property_id,
    read: (ax, a) => byProperty(ax, `${a}.property_id`),
  },

  units: {
    label: 'Units', singular: 'Unit', title: (r) => `Unit ${r.unit_number}`,
    fields: [
      f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
      f('building_id', 'ref', { ref: 'buildings', sameProperty: true }),
      f('floor_plan_id', 'ref', { ref: 'floor_plans', sameProperty: true, label: 'floor plan' }),
      f('unit_number', 'string', { required: true, max: 30, label: 'unit #' }),
      f('bedrooms', 'int', { max: 50, default: 0 }),
      f('bathrooms', 'decimal', { max: 50, default: 0 }),
      f('area_sqft', 'int', { label: 'area (sq ft)' }),
      f('market_rent_cents', 'money', { label: 'market rent' }),
      f('status', 'enum', { values: ENUMS.unit_status, default: 'vacant' }),
    ],
    list: ['unit_number', 'property_id', 'bedrooms', 'bathrooms', 'market_rent_cents', 'status'],
    search: ['unit_number'],
    propertyOf: (r) => r.property_id,
    read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
      ax.roles.has('resident') && { sql: `${a}.id IN (${MY_UNITS})`, params: [ax.userId] }),
    children: [['leases', 'unit_id'], ['work_orders', 'unit_id']],
  },

  owners: {
    label: 'Owners', singular: 'Owner', title: (r) => r.name,
    fields: [
      f('name', 'string', { required: true, max: 120 }),
      f('entity_type', 'enum', { values: ENUMS.entity_type, default: 'individual', label: 'entity type' }),
      f('email', 'email', { max: 200 }),
      f('phone', 'string', { max: 40 }),
      f('tax_id_last4', 'string', { max: 4, pattern: /^\d{4}$/, patternMessage: 'only the last 4 digits', label: 'tax ID (last 4)' }),
      f('user_id', 'ref', { ref: 'users', readonly: true, label: 'linked account' }),
      f('formation_state', 'string', { max: 2, pattern: /^[A-Z]{2}$/, patternMessage: 'a two-letter state code, like DE', label: 'state of formation', section: 'Legal entity' }),
      f('formed_on', 'date', { label: 'date formed', section: 'Legal entity' }),
      f('registered_agent', 'string', { max: 200, label: 'registered agent', section: 'Legal entity' }),
      f('annual_report_due_on', 'date', { label: 'next annual report due', section: 'Legal entity' }),
      f('currency', 'string', { max: 3, pattern: /^[A-Z]{3}$/, patternMessage: 'a three-letter currency code, like USD', default: 'USD', section: 'Legal entity' }),
      f('parent_owner_id', 'ref', { ref: 'owners', label: 'owned by (holding company)', section: 'Legal entity' }),
      f('entity_notes', 'text', { max: 2000, label: 'entity notes', section: 'Legal entity' }),
    ],
    list: ['name', 'entity_type', 'email'],
    search: ['name', 'email'],
    read: (ax, a) => ax.isAdmin ? TRUE : any(
      ax.roles.has('property_manager') && {
        sql: `(${a}.created_by = ? OR ${a}.id IN (SELECT owner_id FROM property_ownerships WHERE property_id IN (${MANAGED})))`,
        params: [ax.userId, ax.userId],
      },
      ax.roles.has('owner') && { sql: `${a}.user_id = ?`, params: [ax.userId] }),
    canCreate: (ax) => managerOrAdmin(ax),
    canUpdate: (ax, row) => ax.isAdmin || (ax.roles.has('property_manager') && canRead(ax, 'owners', row.id)),
    canDelete: (ax) => ax.isAdmin,
    // A holding company cannot end up owning itself (lib/entities).
    rules: (data, ax, row) => {
      if (!row || !data.parent_owner_id) return [];
      try { require('./entities').checkParent(row.id, data.parent_owner_id); } catch (e) { return [`parent owner: ${e.message}`]; }
      return [];
    },
    linkRole: 'owner',
  },

  residents: {
    label: 'Residents', singular: 'Resident', title: (r) => `${r.first_name} ${r.last_name}`,
    fields: [
      f('first_name', 'string', { required: true, max: 80, label: 'first name' }),
      f('last_name', 'string', { required: true, max: 80, label: 'last name' }),
      f('email', 'email', { max: 200 }),
      f('phone', 'string', { max: 40 }),
      f('emergency_contact_name', 'string', { max: 120, label: 'emergency contact', section: 'Emergency & household' }),
      f('emergency_contact_phone', 'string', { max: 40, label: 'emergency contact phone', section: 'Emergency & household' }),
      f('pets', 'string', { max: 300, label: 'pets', section: 'Emergency & household' }),
      f('vehicles', 'string', { max: 300, label: 'vehicles (make, color, plate)', section: 'Emergency & household' }),
      f('user_id', 'ref', { ref: 'users', readonly: true, label: 'linked account' }),
    ],
    list: ['first_name', 'last_name', 'email', 'phone'],
    search: ['first_name', 'last_name', 'email'],
    read: (ax, a) => ax.isAdmin ? TRUE : any(
      ax.roles.has('property_manager') && {
        sql: `(${a}.created_by = ? OR ${a}.id IN (SELECT lr.resident_id FROM lease_residents lr JOIN leases l ON l.id = lr.lease_id
               JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${MANAGED})))`,
        params: [ax.userId, ax.userId],
      },
      ax.roles.has('resident') && { sql: `${a}.user_id = ?`, params: [ax.userId] }),
    canCreate: (ax) => managerOrAdmin(ax),
    canUpdate: (ax, row) => ax.isAdmin || (ax.roles.has('property_manager') && canRead(ax, 'residents', row.id)),
    canDelete: (ax) => ax.isAdmin,
    linkRole: 'resident',
  },

  leases: {
    label: 'Leases', singular: 'Lease', title: (r) => `Lease #${r.id}`, audited: true,
    fields: [
      f('unit_id', 'ref', { ref: 'units', required: true, immutable: true }),
      f('status', 'enum', { values: ENUMS.lease_status, default: 'draft' }),
      f('start_date', 'date', { required: true, label: 'start date' }),
      f('end_date', 'date', { label: 'end date (blank = month-to-month)' }),
      f('rent_cents', 'money', { required: true, label: 'monthly rent' }),
      f('deposit_cents', 'money', { default: 0, label: 'security deposit' }),
      f('rent_due_day', 'int', { min: 1, max: 28, default: 1, label: 'rent due day' }),
      f('lease_type', 'enum', { values: ENUMS.lease_type, label: 'lease type', section: 'Lease type & space' }),
      f('rentable_sqft', 'int', { min: 0, max: 10000000, label: 'rentable sq ft', section: 'Lease type & space' }),
      f('pro_rata_share_pct', 'decimal', { max: 100, label: "pro-rata share of the building's expenses (%)", section: 'Lease type & space' }),
      f('notes', 'text', { section: 'Notes' }),
    ],
    list: ['unit_id', 'status', 'start_date', 'end_date', 'rent_cents'],
    search: ['notes'],
    propertyOf: (r) => unitProperty(r.unit_id),
    read: (ax, a) => any(byProperty(ax, `(SELECT property_id FROM units WHERE id = ${a}.unit_id)`),
      ax.roles.has('resident') && { sql: `${a}.id IN (${MY_LEASES})`, params: [ax.userId] }),
    // Only drafts can be deleted; signed leases are ended or cancelled instead.
    canDelete: (ax, row) => row.status === 'draft' && manages(ax, unitProperty(row.unit_id)),
    rules: (data) => (data.end_date && data.start_date && data.end_date < data.start_date ? ['end date: must be on or after the start date.'] : []),
    children: [['charges', 'lease_id'], ['payments', 'lease_id'], ['insurance_policies', 'lease_id'], ['lease_renewals', 'lease_id'], ['move_out_notices', 'lease_id'], ['deposit_statements', 'lease_id']],
  },

  vendors: {
    label: 'Vendors', singular: 'Vendor', title: (r) => r.company_name,
    fields: [
      f('company_name', 'string', { required: true, max: 120, label: 'company' }),
      f('trade', 'enum', { values: ENUMS.trade, default: 'general' }),
      f('email', 'email', { max: 200 }),
      f('phone', 'string', { max: 40 }),
      f('coi_expires_on', 'date', { label: 'insurance (COI) expires' }),
      f('w9_on_file', 'bool', { label: 'W-9 on file', default: 0 }),
      f('user_id', 'ref', { ref: 'users', readonly: true, label: 'linked account' }),
    ],
    list: ['company_name', 'trade', 'phone', 'coi_expires_on'],
    search: ['company_name', 'email'],
    // A shared directory for managers; vendors see their own record.
    read: (ax, a) => (managerOrAdmin(ax) ? TRUE : ax.roles.has('vendor') ? { sql: `${a}.user_id = ?`, params: [ax.userId] } : FALSE),
    canCreate: (ax) => managerOrAdmin(ax),
    canUpdate: (ax) => managerOrAdmin(ax),
    canDelete: (ax) => ax.isAdmin,
    linkRole: 'vendor',
  },

  work_orders: {
    label: 'Work orders', singular: 'Work order', title: (r) => r.title,
    fields: [
      f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
      f('unit_id', 'ref', { ref: 'units', sameProperty: true }),
      f('vendor_id', 'ref', { ref: 'vendors', label: 'vendor' }),
      f('title', 'string', { required: true, max: 160 }),
      f('description', 'text'),
      f('category', 'enum', { values: ENUMS.trade, default: 'general' }),
      f('priority', 'enum', { values: ENUMS.priority, default: 'normal' }),
      f('status', 'enum', { values: ENUMS.wo_status, default: 'new' }),
    ],
    list: ['title', 'property_id', 'unit_id', 'priority', 'status', 'created_at'],
    search: ['title', 'description'],
    propertyOf: (r) => r.property_id,
    read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
      ax.roles.has('vendor') && { sql: `${a}.vendor_id IN (${MY_VENDORS})`, params: [ax.userId] },
      ax.roles.has('resident') && { sql: `${a}.created_by = ?`, params: [ax.userId] }),
    canCreate: (ax, data) => manages(ax, data.property_id) || residentCanReport(ax, data),
    // Vendors may only move the status of jobs assigned to them.
    canUpdate: (ax, row) => manages(ax, row.property_id) || isAssignedVendor(ax, row),
    writableFor: (ax, row) => {
      if (row) return !manages(ax, row.property_id) && isAssignedVendor(ax, row) ? ['status'] : null;
      // Residents reporting a problem cannot assign vendors or set the status.
      return managerOrAdmin(ax) ? null : ['property_id', 'unit_id', 'title', 'description', 'category', 'priority'];
    },
    rules: (data, ax, row) => {
      if (row && isAssignedVendor(ax, row) && !manages(ax, row.property_id) && data.status
        && !['assigned', 'in_progress', 'on_hold', 'completed'].includes(data.status)) {
        return ['status: vendors can set assigned, in progress, on hold or completed.'];
      }
      return [];
    },
    beforeWrite: (data, row) => {
      if (data.status === 'completed' && (!row || row.status !== 'completed')) data.completed_at = new Date().toISOString();
      if (data.vendor_id && (!row || row.status === 'new') && !data.status) data.status = 'assigned';
      require('./sla').stamp(data, row); // response and completion targets
    },
    afterCreate: (ax, id) => {
      const wo = one('SELECT * FROM work_orders WHERE id = ?', id);
      require('./maintenance').triageRules(wo);
      require('./workflows').fire('work_order.created', { entityType: 'work_order', entity: wo, propertyId: wo.property_id, ax });
    },
    children: [['bids', 'work_order_id'], ['bills', 'work_order_id']],
  },

  payments: {
    label: 'Payments', singular: 'Payment', title: (r) => `Payment #${r.id}`, audited: true,
    fields: [
      f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true }),
      f('amount_cents', 'money', { required: true, min: 1, label: 'amount' }),
      f('method', 'enum', { values: ENUMS.pay_method, required: true }),
      f('status', 'enum', { values: ENUMS.pay_status, default: 'succeeded' }),
      f('received_on', 'date', { required: true, label: 'received on' }),
      f('reference', 'string', { max: 120, label: 'reference / check #' }),
      f('memo', 'string', { max: 500 }),
    ],
    list: ['lease_id', 'amount_cents', 'method', 'status', 'received_on'],
    search: ['reference', 'memo'],
    propertyOf: (r) => leaseProperty(r.lease_id),
    read: (ax, a) => any(byProperty(ax, `(SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ${a}.lease_id)`),
      ax.roles.has('resident') && { sql: `${a}.lease_id IN (${MY_LEASES})`, params: [ax.userId] }),
    canDelete: () => false, // never deleted; set status to voided
    // Every payment is posted to the ledger and applied to the oldest open charges.
    afterCreate: (ax, id) => {
      require('./accounting').syncPayment(id, ax.userId);
      const p = one('SELECT * FROM payments WHERE id = ?', id);
      if (p.status === 'succeeded') require('./workflows').fire('payment.received', { entityType: 'payment', entity: p, propertyId: leaseProperty(p.lease_id), ax });
    },
    afterUpdate: (ax, row) => require('./accounting').syncPayment(row.id, ax.userId),
  },
};

const OPS = require('./resources-ops')({
  f, db, any, TRUE, FALSE, byProperty, manages, managerOrAdmin: (ax) => ax.isAdmin || ax.roles.has('property_manager'),
  MY_LEASES, MY_VENDORS, MY_UNITS, ENUMS,
});
Object.assign(ENUMS, OPS.E);
Object.assign(RESOURCES, OPS.defs);

function residentCanReport(ax, data) {
  if (!ax.roles.has('resident') || !data.unit_id) return false;
  const ok = one(`SELECT 1 FROM units WHERE id = ? AND property_id = ? AND id IN (${MY_CURRENT_UNITS})`, data.unit_id, data.property_id, ax.userId);
  return Boolean(ok);
}

function isAssignedVendor(ax, row) {
  if (!ax.roles.has('vendor') || !row.vendor_id) return false;
  return Boolean(one('SELECT 1 FROM vendors WHERE id = ? AND user_id = ?', row.vendor_id, ax.userId));
}

// Defaults for property-scoped resources: managers of the property (and admins) write.
// Then every policy is wrapped so a staff role limits it by section.
for (const [name, def] of Object.entries(RESOURCES)) {
  def.name = name;
  def.table = name;
  if (def.propertyOf) {
    def.canCreate ||= (ax, data) => manages(ax, def.propertyOf(data));
    def.canUpdate ||= (ax, row) => manages(ax, def.propertyOf(row));
    def.canDelete ||= (ax, row) => manages(ax, def.propertyOf(row));
  }
  def.section = ROLE_DEFS.RESOURCE_SECTIONS[name] || null;
  if (def.section) {
    const { read, canCreate, canUpdate, canDelete } = def;
    def.read = (ax, a) => read(gate(ax, def.section, 'view'), a);
    if (canCreate) def.canCreate = (ax, data) => canCreate(gate(ax, def.section, 'edit'), data);
    if (canUpdate) def.canUpdate = (ax, row) => canUpdate(gate(ax, def.section, 'edit'), row);
    if (canDelete) def.canDelete = (ax, row) => canDelete(gate(ax, def.section, 'edit'), row);
  }
}

function getDef(name) {
  if (!Object.hasOwn(RESOURCES, name)) return null;
  return RESOURCES[name];
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
function list(ax, name, query = {}, { max = null } = {}) {
  const def = getDef(name);
  const scope = def.read(ax, 't');
  const where = [scope.sql];
  const params = [...scope.params];
  for (const field of def.fields) {
    const v = query[field.name];
    if (v === undefined || v === '' || !['ref', 'enum', 'int', 'bool'].includes(field.type)) continue;
    try {
      const c = coerce(field, v, 'api');
      where.push(`t.${field.name} = ?`);
      params.push(c);
    } catch { throw new ValidationError([`${field.name}: invalid filter.`]); }
  }
  // Custom fields: ?cf_<key>= filters, and q also searches their text (lib/custom-fields).
  const showPrivate = CF().supports(name) && seesPrivate(ax, def);
  if (CF().supports(name)) {
    try {
      const cf = CF().filterSql(name, 't', query, showPrivate);
      where.push(...cf.where); params.push(...cf.params);
    } catch (e) { throw new ValidationError([e.message]); }
  }
  if (query.q && def.search) {
    const cfq = CF().supports(name) ? CF().searchSql(name, 't', query.q, showPrivate) : null;
    where.push(`(${def.search.map((c) => `t.${c} LIKE ?`).join(' OR ')}${cfq ? ` OR ${cfq.sql}` : ''})`);
    params.push(...def.search.map(() => `%${String(query.q).slice(0, 100)}%`), ...(cfq ? cfq.params : []));
  }
  const perPage = max || Math.min(Math.max(parseInt(query.per_page, 10) || 25, 1), 100);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM ${def.table} t WHERE ${where.join(' AND ')}`).get(...params);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const page = max ? 1 : Math.min(Math.max(parseInt(query.page, 10) || 1, 1), pages);
  const rows = db
    .prepare(`SELECT t.* FROM ${def.table} t WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ? OFFSET ?`)
    .all(...params, perPage, (page - 1) * perPage);
  return { data: rows, page, pages, per_page: perPage, total };
}

function get(ax, name, id) {
  const def = getDef(name);
  if (!def || !Number.isSafeInteger(id)) return null;
  const scope = def.read(ax, 't');
  return db.prepare(`SELECT t.* FROM ${def.table} t WHERE t.id = ? AND ${scope.sql}`).get(id, ...scope.params) || null;
}

function canRead(ax, name, id) {
  return Boolean(get(ax, name, id));
}

/**
 * Removes fields the person may not see: private fields are for staff, owners
 * and admins; financial fields only for admins, owners of that property and
 * staff whose role includes the owner's financials.
 */
function present(ax, name, row) {
  const def = getDef(name);
  if (row && CF().supports(name)) row = { ...row, custom_fields: CF().valuesFor(name, row.id, { showPrivate: seesPrivate(ax, def) }) };
  if (!row || ax.isAdmin || (!def.privateFields && !def.financialFields)) return row;
  const copy = { ...row };
  const pid = def.propertyOf ? def.propertyOf(row) : null;
  const ownsIt = ax.roles.has('owner') && pid && Boolean(one(`SELECT 1 FROM properties WHERE id = ? AND id IN (${OWNED})`, pid, ax.userId));
  const staffSees = ax.staff && ax.staff.perms[def.section] !== 'none';
  if (def.privateFields && !staffSees && !ax.roles.has('owner')) for (const k of def.privateFields) delete copy[k];
  if (def.financialFields && !ownsIt && !(ax.staff && ROLE_DEFS.rank(ax.staff.perms.financials) >= 1)) for (const k of def.financialFields) delete copy[k];
  return copy;
}

/** Whether this person sees private custom fields: admins, staff whose role covers the section, and owners. */
function seesPrivate(ax, def) {
  if (ax.isAdmin) return true;
  return Boolean((ax.staff && ax.staff.perms[def.section] && ax.staff.perms[def.section] !== 'none') || ax.roles.has('owner'));
}

/** Fields this user may set on this resource (create when row is null). */
function writableFields(ax, def, row) {
  const special = def.writableFor && def.writableFor(ax, row);
  if (special) return def.fields.filter((x) => special.includes(x.name));
  const fin = def.financialFields && !ax.isAdmin && !(ax.staff && ax.staff.perms.financials === 'edit') ? new Set(def.financialFields) : null;
  return def.fields.filter((x) => !x.readonly && !(row && x.immutable) && !(fin && fin.has(x.name)));
}

function checkRefs(ax, def, data, existing) {
  const errors = [];
  const merged = { ...existing, ...data };
  const propertyId = def.propertyOf ? def.propertyOf(merged) : null;
  for (const field of def.fields) {
    if (field.type !== 'ref' || data[field.name] == null || field.ref === 'users') continue;
    // A reference must point at something the user can see.
    const target = get(ax, field.ref, data[field.name]);
    if (!target) {
      errors.push(`${field.label}: not found.`);
      continue;
    }
    if (field.sameProperty && target.property_id !== propertyId) errors.push(`${field.label}: belongs to a different property.`);
  }
  return errors;
}

/** Separates `custom_fields` (lib/custom-fields.js) from the record's own fields. */
function splitCustom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('custom_fields' in input)) return [input, undefined];
  const { custom_fields: cf, ...plain } = input;
  return [plain, cf];
}
const CF = () => require('./custom-fields');

function create(ax, name, input, { source = 'api' } = {}) {
  const def = getDef(name);
  const writable = writableFields(ax, def, null);
  const [plain, cfIn] = splitCustom(input);
  const data = validate(def, plain, { source, writable });
  for (const field of def.fields) if (data[field.name] === undefined && field.default !== undefined && writable.includes(field)) data[field.name] = field.default;
  const cf = CF().prepare(name, cfIn, { creating: true });
  const errors = [...checkRefs(ax, def, data, {}), ...(def.rules ? def.rules(data, ax, null) : []), ...cf.errors];
  if (errors.length) throw new ValidationError(errors);
  if (!def.canCreate(ax, data)) throw Object.assign(new Error('You do not have permission to create this here.'), { status: 403 });
  if (def.beforeWrite) def.beforeWrite(data, null, ax);
  const cols = Object.keys(data);
  const hasCreatedBy = db.prepare(`SELECT 1 FROM pragma_table_info('${def.table}') WHERE name = 'created_by'`).get();
  if (hasCreatedBy) cols.push('created_by');
  const values = cols.map((c) => (c === 'created_by' ? ax.userId : data[c]));
  db.exec('SAVEPOINT r_tx');
  try {
    const id = def.customCreate
      ? def.customCreate(ax, data)
      : db.prepare(`INSERT INTO ${def.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`).get(...values).id;
    if (def.afterCreate) def.afterCreate(ax, id);
    if (cf.writes.length) CF().write(name, id, cf.writes, ax.userId);
    if (def.linkRole && data.email) linkRecordToUser(def, id, data.email);
    db.exec('RELEASE r_tx');
    return db.prepare(`SELECT * FROM ${def.table} WHERE id = ?`).get(id);
  } catch (err) {
    db.exec('ROLLBACK TO r_tx'); db.exec('RELEASE r_tx');
    throw translateDbError(err);
  }
}

function update(ax, name, id, input, { source = 'api' } = {}) {
  const def = getDef(name);
  const row = get(ax, name, id);
  if (!row) return null;
  if (!def.canUpdate(ax, row)) throw Object.assign(new Error('You do not have permission to change this.'), { status: 403 });
  const writable = writableFields(ax, def, row);
  const [plain, cfIn] = splitCustom(input);
  const data = validate(def, plain, { partial: true, source, writable });
  const cf = CF().prepare(name, cfIn);
  const errors = [...checkRefs(ax, def, data, row), ...(def.rules ? def.rules({ ...row, ...data }, ax, row) : []), ...cf.errors];
  if (errors.length) throw new ValidationError(errors);
  if (def.beforeWrite) def.beforeWrite(data, row, ax);
  const cols = Object.keys(data);
  if (cols.length === 0 && !cf.writes.length) return row;
  const hasUpdatedAt = 'updated_at' in row;
  db.exec('SAVEPOINT r_tx');
  try {
    if (cols.length) {
      db.prepare(`UPDATE ${def.table} SET ${cols.map((c) => `${c} = ?`).join(', ')}${hasUpdatedAt ? ", updated_at = datetime('now')" : ''} WHERE id = ?`)
        .run(...cols.map((c) => data[c]), row.id);
    }
    if (cf.writes.length) CF().write(name, row.id, cf.writes, ax.userId);
    if (cols.length && def.afterUpdate) def.afterUpdate(ax, db.prepare(`SELECT * FROM ${def.table} WHERE id = ?`).get(row.id), row);
    db.exec('RELEASE r_tx');
  } catch (err) {
    db.exec('ROLLBACK TO r_tx'); db.exec('RELEASE r_tx');
    throw translateDbError(err);
  }
  if (def.linkRole && data.email) linkRecordToUser(def, row.id, data.email);
  return db.prepare(`SELECT * FROM ${def.table} WHERE id = ?`).get(row.id);
}

function remove(ax, name, id) {
  const def = getDef(name);
  const row = get(ax, name, id);
  if (!row) return null;
  if (!def.canDelete(ax, row)) throw Object.assign(new Error('This record cannot be deleted by you.'), { status: 403 });
  const mediaFiles = name === 'work_orders' ? require('./wo-media').storageNames(row.id) : [];
  try {
    db.prepare(`DELETE FROM ${def.table} WHERE id = ?`).run(row.id);
  } catch (err) {
    throw translateDbError(err);
  }
  if (def.afterDelete) def.afterDelete(ax, row);
  if (mediaFiles.length) require('./wo-media').unlinkFiles(mediaFiles);
  if (CF().supports(name)) db.prepare('DELETE FROM custom_field_values WHERE record_id = ? AND field_id IN (SELECT id FROM custom_field_defs WHERE resource = ?)').run(row.id, name);
  return row;
}

function linkRecordToUser(def, id, email) {
  const user = store.getUserByEmail(email);
  if (!user || !user.email_verified_at) return; // only accounts that proved they own the address
  db.prepare(`UPDATE ${def.table} SET user_id = ? WHERE id = ? AND user_id IS NULL`).run(user.id, id);
  grantRole(user.id, def.linkRole);
}

function translateDbError(err) {
  const msg = String(err.message || '');
  if (msg.includes('UNIQUE constraint failed')) return new ValidationError(['A record with these details already exists.']);
  if (msg.includes('FOREIGN KEY constraint failed')) return new ValidationError(['Other records depend on this one, so it cannot be removed.']);
  if (msg.includes('CHECK constraint failed') || msg.includes('cannot be deleted')) return new ValidationError([msg.replace(/^.*?: /, '')]);
  return err;
}

// ---------------------------------------------------------------------------
// Join tables: residents on a lease, owners of a property
// ---------------------------------------------------------------------------
function leaseResidents(ax, leaseId) {
  if (!get(ax, 'leases', leaseId)) return null;
  const scope = RESOURCES.residents.read(ax, 'r');
  // Residents see co-residents on their own lease by name only.
  return db.prepare(
    `SELECT lr.role, r.id, r.first_name, r.last_name,
            CASE WHEN ${scope.sql} THEN r.email ELSE NULL END AS email,
            CASE WHEN ${scope.sql} THEN r.phone ELSE NULL END AS phone
     FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? ORDER BY lr.role, r.last_name`
  ).all(...scope.params, ...scope.params, leaseId);
}

function addLeaseResident(ax, leaseId, input) {
  const lease = get(ax, 'leases', leaseId);
  if (!lease) return null;
  if (!manages(ax, unitProperty(lease.unit_id))) throw Object.assign(new Error('Only the property manager can change who is on a lease.'), { status: 403 });
  const residentId = coerce(f('resident_id', 'ref'), input.resident_id, 'api');
  const role = input.role || 'primary';
  if (!ENUMS.lease_role.includes(role)) throw new ValidationError([`role: must be one of ${ENUMS.lease_role.join(', ')}.`]);
  if (!residentId || !get(ax, 'residents', residentId)) throw new ValidationError(['resident: not found.']);
  db.prepare('INSERT INTO lease_residents (lease_id, resident_id, role) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role')
    .run(leaseId, residentId, role);
  return leaseResidents(ax, leaseId);
}

function removeLeaseResident(ax, leaseId, residentId) {
  const lease = get(ax, 'leases', leaseId);
  if (!lease) return null;
  if (!manages(ax, unitProperty(lease.unit_id))) throw Object.assign(new Error('Only the property manager can change who is on a lease.'), { status: 403 });
  db.prepare('DELETE FROM lease_residents WHERE lease_id = ? AND resident_id = ?').run(leaseId, residentId);
  return leaseResidents(ax, leaseId);
}

function propertyOwners(ax, propertyId) {
  if (!get(ax, 'properties', propertyId)) return null;
  return db.prepare(
    `SELECT po.ownership_pct, o.id, o.name, o.entity_type FROM property_ownerships po JOIN owners o ON o.id = po.owner_id
     WHERE po.property_id = ? ORDER BY po.ownership_pct DESC`
  ).all(propertyId);
}

function setPropertyOwner(ax, propertyId, input) {
  if (!get(ax, 'properties', propertyId)) return null;
  if (!manages(ax, propertyId, 'ownership')) throw Object.assign(new Error('Your role cannot change ownership records.'), { status: 403 });
  const ownerId = coerce(f('owner_id', 'ref'), input.owner_id, 'api');
  const pct = coerce(f('ownership_pct', 'decimal'), input.ownership_pct ?? 100, 'api');
  if (!ownerId || !get(ax, 'owners', ownerId)) throw new ValidationError(['owner: not found.']);
  if (!(pct > 0 && pct <= 100)) throw new ValidationError(['ownership %: must be more than 0 and at most 100.']);
  const others = one('SELECT COALESCE(SUM(ownership_pct), 0) AS s FROM property_ownerships WHERE property_id = ? AND owner_id != ?', propertyId, ownerId).s;
  if (others + pct > 100.0001) throw new ValidationError([`ownership %: shares would add up to ${others + pct}%, more than 100%.`]);
  db.prepare(
    'INSERT INTO property_ownerships (property_id, owner_id, ownership_pct) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET ownership_pct = excluded.ownership_pct'
  ).run(propertyId, ownerId, pct);
  require('./books').fillFromOwnership(propertyId);
  return propertyOwners(ax, propertyId);
}

function removePropertyOwner(ax, propertyId, ownerId) {
  if (!get(ax, 'properties', propertyId)) return null;
  if (!manages(ax, propertyId, 'ownership')) throw Object.assign(new Error('Your role cannot change ownership records.'), { status: 403 });
  db.prepare('DELETE FROM property_ownerships WHERE property_id = ? AND owner_id = ?').run(propertyId, ownerId);
  return propertyOwners(ax, propertyId);
}

function propertyManagers(propertyId) {
  return db.prepare(
    'SELECT u.id, u.display_name, u.email FROM property_staff s JOIN users u ON u.id = s.user_id WHERE s.property_id = ? ORDER BY u.display_name'
  ).all(propertyId);
}

/** Audit history of one record, for admins and the record's managers. */
function auditTrail(ax, name, id) {
  const def = getDef(name);
  const row = get(ax, name, id);
  if (!def || !def.audited || !row) return null;
  if (!ax.isAdmin && !manages(ax, def.propertyOf(row))) return null;
  return db.prepare(
    `SELECT a.id, a.at, a.action, a.before_json, a.after_json, a.ip, u.display_name AS actor
     FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.entity_type = ? AND a.entity_id = ? ORDER BY a.id DESC LIMIT 200`
  ).all(def.table, String(row.id));
}

/** Headline numbers for the workspace, within the user's scope. */
function overview(ax) {
  const count = (name, extra = '') => {
    const s = RESOURCES[name].read(ax, 't');
    return db.prepare(`SELECT COUNT(*) AS n FROM ${name} t WHERE ${s.sql}${extra}`).get(...s.params).n;
  };
  const units = count('units');
  const occupied = count('units', " AND t.status IN ('occupied', 'notice')");
  const month = new Date().toISOString().slice(0, 7);
  const pay = RESOURCES.payments.read(ax, 't');
  const collected = db.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS c FROM payments t WHERE ${pay.sql} AND t.status = 'succeeded' AND substr(t.received_on, 1, 7) = ?`
  ).get(...pay.params, month).c;
  const d = new Date();
  const lastMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const collectedLast = db.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS c FROM payments t WHERE ${pay.sql} AND t.status = 'succeeded' AND substr(t.received_on, 1, 7) = ?`
  ).get(...pay.params, lastMonth).c;
  return {
    properties: count('properties'),
    units,
    occupied,
    occupancy_pct: units ? Math.round((occupied / units) * 1000) / 10 : null,
    active_leases: count('leases', " AND t.status IN ('active', 'notice')"),
    open_work_orders: count('work_orders', " AND t.status NOT IN ('completed', 'cancelled')"),
    collected_this_month_cents: collected,
    collected_last_month_cents: collectedLast,
    vendors: count('vendors'),
  };
}

/** Public description of the API, generated from the definitions. */
function schema() {
  return Object.values(RESOURCES).map((def) => ({
    resource: def.name,
    endpoint: `/api/v1/${def.name}`,
    audited: Boolean(def.audited),
    fields: def.fields.map((x) => ({
      name: x.name, type: x.type, required: Boolean(x.required), ...(x.values && { values: x.values }),
      ...(x.ref && { references: x.ref }), ...(x.readonly && { readonly: true }), ...(x.immutable && { immutable: true }),
      ...(x.type === 'money' && { unit: 'cents' }),
    })),
    filters: def.fields.filter((x) => ['ref', 'enum', 'int', 'bool'].includes(x.type)).map((x) => x.name).concat(def.search ? ['q'] : []),
  }));
}

module.exports = {
  ROLES, RESOURCES, ENUMS, ValidationError,
  seesPrivate, accessFor, gate, staffRoleFor, grantRole, revokeRole, linkPeopleByEmail, manages,
  getDef, list, get, canRead, create, update, remove, writableFields, present,
  leaseResidents, addLeaseResident, removeLeaseResident,
  propertyOwners, setPropertyOwner, removePropertyOwner, propertyManagers,
  auditTrail, overview, schema, dollarsToCents, validate,
};
