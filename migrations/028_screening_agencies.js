'use strict';
// Screening, part 2: the consumer reporting agencies the company uses. An
// adverse action notice must name the agency that supplied the report (with
// its address and phone), so each application remembers which one was used and
// when the applicant was asked to complete screening with it. No Social
// Security numbers are stored here: the applicant gives them to the agency.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE screening_agencies (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      address     TEXT    NOT NULL,
      phone       TEXT    NOT NULL,
      website     TEXT    NOT NULL DEFAULT '',
      invite_url  TEXT    NOT NULL DEFAULT '',
      is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX idx_screening_agencies_default ON screening_agencies(is_default) WHERE is_default = 1;
    ALTER TABLE applications ADD COLUMN screening_agency_id INTEGER REFERENCES screening_agencies(id) ON DELETE SET NULL;
    ALTER TABLE applications ADD COLUMN screening_requested_at TEXT;
  `);
  createAuditTriggers(db, 'screening_agencies');
};
