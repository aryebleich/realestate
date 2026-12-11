'use strict';
// Collections, part 2: letters to the tenant (reminder, demand, final notice),
// referral to a collection agency, settlements, and payment plan requests
// from the tenant portal. Additive: one new table, agency columns on the case,
// and the timeline's event list widened (SQLite cannot change a CHECK, so the
// events table is copied into a new one with the same rows and ids).
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE collection_letters (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id     INTEGER NOT NULL REFERENCES collection_cases(id) ON DELETE CASCADE,
      kind        TEXT    NOT NULL CHECK (kind IN ('reminder', 'demand', 'final')),
      pay_by      TEXT    NOT NULL,
      amount_cents INTEGER NOT NULL,
      body        TEXT    NOT NULL,
      sent_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_collection_letters_case ON collection_letters(case_id);

    ALTER TABLE collection_cases ADD COLUMN agency_name TEXT;
    ALTER TABLE collection_cases ADD COLUMN agency_ref TEXT;
    ALTER TABLE collection_cases ADD COLUMN agency_placed_on TEXT;
    ALTER TABLE collection_cases ADD COLUMN agency_placed_cents INTEGER;
    ALTER TABLE collection_cases ADD COLUMN agency_fee_pct REAL;

    CREATE TABLE collection_events_new (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id      INTEGER NOT NULL REFERENCES collection_cases(id) ON DELETE CASCADE,
      kind         TEXT    NOT NULL CHECK (kind IN ('opened', 'note', 'call', 'email', 'text', 'visit', 'promise', 'stage',
                     'plan', 'plan_cancelled', 'plan_defaulted', 'plan_completed', 'missed_installment', 'write_off', 'write_off_void', 'closed', 'reopened',
                     'letter', 'agency', 'agency_recalled', 'settled', 'plan_request')),
      body         TEXT,
      amount_cents INTEGER,
      ref_id       INTEGER,
      user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO collection_events_new (id, case_id, kind, body, amount_cents, ref_id, user_id, created_at)
      SELECT id, case_id, kind, body, amount_cents, ref_id, user_id, created_at FROM collection_events;
    DROP TABLE collection_events;
    ALTER TABLE collection_events_new RENAME TO collection_events;
    CREATE INDEX idx_collection_events_case ON collection_events(case_id, id);
  `);
  createAuditTriggers(db, 'collection_events');
  createAuditTriggers(db, 'collection_letters');
};
