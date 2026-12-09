'use strict';
// Year-end CAM / operating expense reconciliation, and lease credits.
//
// A reconciliation compares each commercial tenant's share of a property's
// actual recoverable costs for a year (CAM, property tax, insurance) with the
// estimates billed to them, then bills the shortfall or credits the overpayment.
// Lease credits are a new record type: they lower what a tenant owes (AR) and
// count toward paying open charges, without being cash.
//
// Additive: new tables only, so existing ledgers are unchanged.
const { createAuditTriggers } = require('../lib/audit');
const DATE = (c) => `CHECK (${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')`;

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE lease_credits (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id     INTEGER NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
      account_id   INTEGER NOT NULL REFERENCES gl_accounts(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      credit_date  TEXT    NOT NULL ${DATE('credit_date')},
      description  TEXT    NOT NULL DEFAULT '',
      source_type  TEXT,
      source_id    INTEGER,
      status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'void')),
      voided_at    TEXT,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_lease_credits_lease ON lease_credits(lease_id, status);

    CREATE TABLE cam_reconciliations (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      year        INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
      status      TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
      due_date    TEXT,
      posted_at   TEXT,
      posted_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (property_id, year)
    );

    -- Actual recoverable cost per pool, from the ledger or entered by hand.
    CREATE TABLE cam_rec_pools (
      rec_id       INTEGER NOT NULL REFERENCES cam_reconciliations(id) ON DELETE CASCADE,
      category     TEXT    NOT NULL CHECK (category IN ('cam', 'tax', 'insurance')),
      ledger_cents INTEGER NOT NULL DEFAULT 0,
      actual_cents INTEGER NOT NULL CHECK (actual_cents >= 0),
      PRIMARY KEY (rec_id, category)
    );

    -- One row per tenant and pool: share of actual costs, estimates billed, difference.
    CREATE TABLE cam_rec_lines (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      rec_id            INTEGER NOT NULL REFERENCES cam_reconciliations(id) ON DELETE CASCADE,
      lease_id          INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      category          TEXT    NOT NULL CHECK (category IN ('cam', 'tax', 'insurance')),
      share_pct         REAL    NOT NULL,
      occupied_days     INTEGER NOT NULL,
      year_days         INTEGER NOT NULL,
      share_cents       INTEGER NOT NULL,
      billed_cents      INTEGER NOT NULL,
      diff_cents        INTEGER NOT NULL,
      charge_id         INTEGER REFERENCES charges(id),
      credit_id         INTEGER REFERENCES lease_credits(id),
      UNIQUE (rec_id, lease_id, category)
    );
  `);
  for (const t of ['lease_credits', 'cam_reconciliations', 'cam_rec_pools', 'cam_rec_lines']) createAuditTriggers(db, t);
};
