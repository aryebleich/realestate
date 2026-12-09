'use strict';
// Custom fields: admins add their own fields to properties, units, leases,
// residents (tenants) and vendors. Additive: new tables only; values are kept
// apart from the records, and every change is in the audit log.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE custom_field_defs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      resource    TEXT    NOT NULL CHECK (resource IN ('properties', 'units', 'leases', 'residents', 'vendors')),
      key         TEXT    NOT NULL CHECK (key GLOB '[a-z]*' AND length(key) BETWEEN 2 AND 40 AND key NOT GLOB '*[^a-z0-9_]*'),
      label       TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
      type        TEXT    NOT NULL CHECK (type IN ('text', 'long_text', 'number', 'money', 'date', 'select', 'checkbox', 'url', 'email', 'phone')),
      options     TEXT    NOT NULL DEFAULT '[]',
      required    INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
      is_private  INTEGER NOT NULL DEFAULT 0 CHECK (is_private IN (0, 1)),
      help        TEXT    NOT NULL DEFAULT '',
      position    INTEGER NOT NULL DEFAULT 0,
      archived    INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (resource, key)
    );

    CREATE TABLE custom_field_values (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      field_id    INTEGER NOT NULL REFERENCES custom_field_defs(id) ON DELETE CASCADE,
      record_id   INTEGER NOT NULL CHECK (record_id > 0),
      value       TEXT    NOT NULL,
      updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (field_id, record_id)
    );
    CREATE INDEX idx_cf_values_record ON custom_field_values(record_id, field_id);
  `);
  for (const t of ['custom_field_defs', 'custom_field_values']) createAuditTriggers(db, t);
};
