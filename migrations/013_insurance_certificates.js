'use strict';
// Certificates of insurance (COIs) for commercial tenants and vendors: the
// coverage each must carry, and the certificates they send, with the file.
//
// Additive: new tables only. vendors.coi_expires_on stays and is kept in step
// with the vendor's latest accepted certificate, so existing checks keep working.
const { createAuditTriggers } = require('../lib/audit');

const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;
const amount = (col) => `${col} INTEGER CHECK (${col} IS NULL OR ${col} >= 0)`;
const flag = (col) => `${col} INTEGER NOT NULL DEFAULT 0 CHECK (${col} IN (0, 1))`;

module.exports = function up(db) {
  db.exec(`
    -- holder_id 0 is the default for every holder of that type.
    CREATE TABLE coi_requirements (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      holder_type            TEXT    NOT NULL CHECK (holder_type IN ('lease', 'vendor')),
      holder_id              INTEGER NOT NULL CHECK (holder_id >= 0),
      ${amount('gl_occurrence_cents')},
      ${amount('gl_aggregate_cents')},
      ${amount('auto_cents')},
      ${amount('umbrella_cents')},
      ${amount('property_cents')},
      ${flag('workers_comp')},
      ${flag('additional_insured')},
      ${flag('waiver_of_subrogation')},
      notes                  TEXT    NOT NULL DEFAULT '',
      updated_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at             TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (holder_type, holder_id)
    );

    CREATE TABLE insurance_certificates (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      holder_type            TEXT    NOT NULL CHECK (holder_type IN ('lease', 'vendor')),
      holder_id              INTEGER NOT NULL CHECK (holder_id > 0),
      insurer                TEXT    NOT NULL,
      policy_number          TEXT    NOT NULL DEFAULT '',
      broker                 TEXT    NOT NULL DEFAULT '',
      broker_email           TEXT    NOT NULL DEFAULT '',
      effective_on           TEXT    ${isDate('effective_on')},
      expires_on             TEXT    NOT NULL ${isDate('expires_on')},
      ${amount('gl_occurrence_cents')},
      ${amount('gl_aggregate_cents')},
      ${amount('auto_cents')},
      ${amount('umbrella_cents')},
      ${amount('property_cents')},
      ${flag('workers_comp')},
      ${flag('additional_insured')},
      ${flag('waiver_of_subrogation')},
      attachment_id          INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
      status                 TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
      review_note            TEXT    NOT NULL DEFAULT '',
      reviewed_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at            TEXT,
      created_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at             TEXT    NOT NULL DEFAULT (datetime('now')),
      CHECK (effective_on IS NULL OR effective_on <= expires_on)
    );
    CREATE INDEX idx_coi_holder ON insurance_certificates(holder_type, holder_id, status);
    CREATE INDEX idx_coi_expiry ON insurance_certificates(expires_on);

    -- Sensible vendor default: $1M per occurrence / $2M aggregate general
    -- liability, $1M auto, workers' comp, and the owner as additional insured.
    INSERT INTO coi_requirements (holder_type, holder_id, gl_occurrence_cents, gl_aggregate_cents, auto_cents, workers_comp, additional_insured)
      VALUES ('vendor', 0, 100000000, 200000000, 100000000, 1, 1);
    -- Commercial tenant default: $1M / $2M general liability, additional insured and waiver of subrogation.
    INSERT INTO coi_requirements (holder_type, holder_id, gl_occurrence_cents, gl_aggregate_cents, additional_insured, waiver_of_subrogation)
      VALUES ('lease', 0, 100000000, 200000000, 1, 1);
  `);
  for (const t of ['coi_requirements', 'insurance_certificates']) createAuditTriggers(db, t);
};
