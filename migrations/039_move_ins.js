'use strict';
// Move-in checklist per lease (lib/move-in): what staff record by hand (keys
// and access handed over, meter readings, utilities, welcome information) and
// when the tenant was marked moved in. The rest of the checklist (lease
// signed, money paid, insurance, signed move-in report) is read from records.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE lease_move_ins (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id            INTEGER NOT NULL UNIQUE REFERENCES leases(id) ON DELETE CASCADE,
      keys_count          INTEGER CHECK (keys_count IS NULL OR keys_count >= 0),
      fobs_count          INTEGER CHECK (fobs_count IS NULL OR fobs_count >= 0),
      mailbox_keys        INTEGER CHECK (mailbox_keys IS NULL OR mailbox_keys >= 0),
      remotes_count       INTEGER CHECK (remotes_count IS NULL OR remotes_count >= 0),
      access_notes        TEXT,
      keys_handed_on      TEXT    CHECK (keys_handed_on IS NULL OR keys_handed_on = date(keys_handed_on)),
      meter_read_on       TEXT    CHECK (meter_read_on IS NULL OR meter_read_on = date(meter_read_on)),
      electric_reading    TEXT,
      gas_reading         TEXT,
      water_reading       TEXT,
      utilities_done      INTEGER NOT NULL DEFAULT 0 CHECK (utilities_done IN (0, 1)),
      utilities_notes     TEXT,
      welcome_done        INTEGER NOT NULL DEFAULT 0 CHECK (welcome_done IN (0, 1)),
      moved_in_on         TEXT    CHECK (moved_in_on IS NULL OR moved_in_on = date(moved_in_on)),
      completed_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `);
};
