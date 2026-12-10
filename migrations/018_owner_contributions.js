'use strict';
// Owner contributions: money an owner puts into a property (to cover a
// shortfall, a repair or a capital project). Each one posts cash in and owner
// equity (3050 Owner contributions); voiding posts the reversing entry.
// Additive: one new table and one new equity account.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE owner_contributions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id     INTEGER NOT NULL REFERENCES owners(id) ON DELETE RESTRICT,
      property_id  INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      received_on  TEXT    NOT NULL CHECK (received_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      method       TEXT    NOT NULL DEFAULT 'ach' CHECK (method IN ('ach', 'wire', 'check', 'card', 'other')),
      reference    TEXT    NOT NULL DEFAULT '' CHECK (length(reference) <= 80),
      purpose      TEXT    NOT NULL DEFAULT '' CHECK (length(purpose) <= 300),
      status       TEXT    NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'void')),
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      voided_at    TEXT
    );
    CREATE INDEX idx_owner_contrib ON owner_contributions(owner_id, property_id, received_on);
  `);
  createAuditTriggers(db, 'owner_contributions');
  if (!db.prepare("SELECT 1 FROM gl_accounts WHERE system_key = 'contributions'").get()) {
    const code = db.prepare("SELECT 1 FROM gl_accounts WHERE code = '3050'").get() ? '3060' : '3050';
    db.prepare("INSERT INTO gl_accounts (code, name, type, system_key) VALUES (?, 'Owner contributions', 'equity', 'contributions')").run(code);
  }
};
