'use strict';
// Lease renewal offers (lib/renewals): new dates and rent offered to the
// tenant, their answer, and the new lease made when they accept.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE lease_renewals (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id          INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      start_date        TEXT    NOT NULL CHECK (start_date = date(start_date)),
      end_date          TEXT    CHECK (end_date IS NULL OR end_date = date(end_date)),
      rent_cents        INTEGER NOT NULL CHECK (rent_cents >= 0),
      offer_expires_on  TEXT    CHECK (offer_expires_on IS NULL OR offer_expires_on = date(offer_expires_on)),
      message           TEXT,
      status            TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'offered', 'accepted', 'declined', 'withdrawn', 'expired')),
      sent_at           TEXT,
      responded_at      TEXT,
      response_note     TEXT,
      new_lease_id      INTEGER REFERENCES leases(id) ON DELETE SET NULL,
      created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_lease_renewals_lease ON lease_renewals(lease_id);
    CREATE UNIQUE INDEX idx_lease_renewals_open ON lease_renewals(lease_id) WHERE status IN ('draft', 'offered');
  `);
};
