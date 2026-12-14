'use strict';
// 1099 filing preparation. Additive: payers (one per LLC or a default),
// which payer each property files under, vendor tax profiles, and yearly
// filings with one form per vendor. Full taxpayer numbers are encrypted in
// their own table (tax_id_secrets), outside the audit trail; records keep only
// the last 4 digits.
const { createAuditTriggers } = require('../lib/audit');

const addr = `
      address_line1 TEXT    NOT NULL DEFAULT '',
      address_line2 TEXT    NOT NULL DEFAULT '',
      city          TEXT    NOT NULL DEFAULT '',
      state         TEXT    NOT NULL DEFAULT '',
      zip           TEXT    NOT NULL DEFAULT ''`;

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE tax_payers (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT    NOT NULL,
      tin_type      TEXT    NOT NULL DEFAULT 'ein' CHECK (tin_type IN ('ein', 'ssn')),
      tin_last4     TEXT    NOT NULL DEFAULT '' CHECK (tin_last4 = '' OR (length(tin_last4) = 4 AND tin_last4 GLOB '[0-9][0-9][0-9][0-9]')),
      phone         TEXT    NOT NULL DEFAULT '',
      email         TEXT    NOT NULL DEFAULT '',
      is_default    INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),${addr},
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX idx_tax_payers_default ON tax_payers(is_default) WHERE is_default = 1;

    CREATE TABLE tax_payer_properties (
      property_id INTEGER PRIMARY KEY REFERENCES properties(id) ON DELETE CASCADE,
      payer_id    INTEGER NOT NULL REFERENCES tax_payers(id) ON DELETE CASCADE
    );

    CREATE TABLE vendor_tax_profiles (
      vendor_id     INTEGER PRIMARY KEY REFERENCES vendors(id) ON DELETE CASCADE,
      legal_name    TEXT    NOT NULL DEFAULT '',
      business_name TEXT    NOT NULL DEFAULT '',
      tin_type      TEXT    NOT NULL DEFAULT 'ein' CHECK (tin_type IN ('ein', 'ssn')),
      tin_last4     TEXT    NOT NULL DEFAULT '' CHECK (tin_last4 = '' OR (length(tin_last4) = 4 AND tin_last4 GLOB '[0-9][0-9][0-9][0-9]')),
      exempt        INTEGER NOT NULL DEFAULT 0 CHECK (exempt IN (0, 1)),
      exempt_reason TEXT    NOT NULL DEFAULT '',${addr},
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE tax_id_secrets (
      kind    TEXT    NOT NULL CHECK (kind IN ('payer', 'vendor')),
      ref_id  INTEGER NOT NULL,
      tin_enc TEXT    NOT NULL,
      PRIMARY KEY (kind, ref_id)
    );

    CREATE TABLE tax1099_filings (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      year         INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
      payer_id     INTEGER NOT NULL REFERENCES tax_payers(id) ON DELETE RESTRICT,
      form         TEXT    NOT NULL DEFAULT 'nec' CHECK (form IN ('nec')),
      status       TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'filed', 'void')),
      threshold_cents INTEGER NOT NULL,
      filed_on     TEXT,
      filed_via    TEXT    NOT NULL DEFAULT '',
      confirmation TEXT    NOT NULL DEFAULT '',
      exported_at  TEXT,
      exported_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX idx_tax1099_live ON tax1099_filings(year, payer_id, form) WHERE status != 'void';

    CREATE TABLE tax1099_forms (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      filing_id      INTEGER NOT NULL REFERENCES tax1099_filings(id) ON DELETE CASCADE,
      vendor_id      INTEGER NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
      amount_cents   INTEGER NOT NULL CHECK (amount_cents >= 0),
      bills          INTEGER NOT NULL DEFAULT 0,
      included       INTEGER NOT NULL DEFAULT 1 CHECK (included IN (0, 1)),
      note           TEXT    NOT NULL DEFAULT '',
      UNIQUE (filing_id, vendor_id)
    );
  `);
  for (const t of ['tax_payers', 'tax_payer_properties', 'vendor_tax_profiles', 'tax1099_filings', 'tax1099_forms']) createAuditTriggers(db, t);
};
