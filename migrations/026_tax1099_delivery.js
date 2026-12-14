'use strict';
// 1099 recipient copies. Additive: vendors' consent to get their tax forms
// electronically (given by the vendor in their portal), and a record of each
// copy furnished (mailed, or sent electronically and when it was first opened).
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE vendor_e_consents (
      vendor_id      INTEGER PRIMARY KEY REFERENCES vendors(id) ON DELETE CASCADE,
      user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      consent_version TEXT   NOT NULL,
      consented_at   TEXT    NOT NULL,
      withdrawn_at   TEXT,
      updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE tax1099_deliveries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      form_id         INTEGER NOT NULL REFERENCES tax1099_forms(id) ON DELETE CASCADE,
      method          TEXT    NOT NULL CHECK (method IN ('mail', 'electronic')),
      delivered_on    TEXT    NOT NULL,
      first_viewed_at TEXT,
      recorded_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_tax1099_deliveries_form ON tax1099_deliveries(form_id);
  `);
  createAuditTriggers(db, 'vendor_e_consents');
  createAuditTriggers(db, 'tax1099_deliveries');
};
