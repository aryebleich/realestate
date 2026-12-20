'use strict';
// Notice to move out (lib/move-out): given by the tenant in the portal (or
// recorded by staff), acknowledged by leasing staff, or withdrawn.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE move_out_notices (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id           INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      given_on           TEXT    NOT NULL CHECK (given_on = date(given_on)),
      move_out_on        TEXT    NOT NULL CHECK (move_out_on = date(move_out_on)),
      forwarding_address TEXT,
      reason             TEXT    CHECK (reason IS NULL OR reason IN ('buying', 'relocating', 'more_space', 'less_space', 'cost', 'condition', 'other')),
      note               TEXT,
      status             TEXT    NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'acknowledged', 'withdrawn')),
      lease_status_before TEXT,
      acknowledged_at    TEXT,
      acknowledged_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      staff_note         TEXT,
      created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_move_out_notices_lease ON move_out_notices(lease_id);
    CREATE UNIQUE INDEX idx_move_out_notices_open ON move_out_notices(lease_id) WHERE status IN ('received', 'acknowledged');
  `);
};
