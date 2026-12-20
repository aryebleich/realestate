'use strict';
// Condition reports and security deposit returns (lib/deposits):
//  - the tenant reviews and signs the move-in (and move-out) inspection in
//    the portal, with a note on anything they disagree with;
//  - an itemized deposit statement after move-out: deductions (each can point
//    at a move-out inspection item), the deposit applied to what is owed, and
//    the refund paid.
module.exports = function up(db) {
  db.exec(`
    ALTER TABLE inspections ADD COLUMN tenant_signed_at TEXT;
    ALTER TABLE inspections ADD COLUMN tenant_signed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE inspections ADD COLUMN tenant_signed_name TEXT;
    ALTER TABLE inspections ADD COLUMN tenant_note TEXT;

    CREATE TABLE deposit_statements (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id          INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      inspection_id     INTEGER REFERENCES inspections(id) ON DELETE SET NULL,
      move_out_on       TEXT    CHECK (move_out_on IS NULL OR move_out_on = date(move_out_on)),
      forwarding_address TEXT,
      notes             TEXT,
      status            TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final', 'refunded', 'void')),
      held_cents        INTEGER,
      deductions_cents  INTEGER,
      applied_cents     INTEGER,
      refund_cents      INTEGER,
      owed_cents        INTEGER,
      credit_id         INTEGER,
      finalized_at      TEXT,
      refund_paid_on    TEXT    CHECK (refund_paid_on IS NULL OR refund_paid_on = date(refund_paid_on)),
      refund_method     TEXT,
      refund_reference  TEXT,
      refund_entry_id   INTEGER,
      created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_deposit_statements_lease ON deposit_statements(lease_id);
    CREATE UNIQUE INDEX idx_deposit_statements_open ON deposit_statements(lease_id) WHERE status IN ('draft', 'final', 'refunded');

    CREATE TABLE deposit_deductions (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      statement_id       INTEGER NOT NULL REFERENCES deposit_statements(id) ON DELETE CASCADE,
      inspection_item_id INTEGER REFERENCES inspection_items(id) ON DELETE SET NULL,
      description        TEXT    NOT NULL,
      amount_cents       INTEGER NOT NULL CHECK (amount_cents > 0),
      charge_id          INTEGER,
      position           INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_deposit_deductions ON deposit_deductions(statement_id, position);
  `);
};
