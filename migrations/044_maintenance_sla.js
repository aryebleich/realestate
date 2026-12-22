'use strict';
// Response and completion targets for repair requests (SLAs): one set for the
// whole portfolio, optionally replaced per property, by priority. Each work
// order keeps when it was first answered and when it is due to be answered
// and finished, worked out from the targets when it is opened (and again if
// its priority changes).
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE maintenance_sla_targets (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      priority      TEXT    NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'emergency')),
      respond_hours INTEGER NOT NULL CHECK (respond_hours BETWEEN 1 AND 2160),
      finish_hours  INTEGER NOT NULL CHECK (finish_hours BETWEEN 1 AND 8760),
      updated_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX idx_sla_targets ON maintenance_sla_targets(IFNULL(property_id, 0), priority);
    INSERT INTO maintenance_sla_targets (property_id, priority, respond_hours, finish_hours) VALUES
      (NULL, 'emergency', 1, 24), (NULL, 'high', 4, 72), (NULL, 'normal', 24, 168), (NULL, 'low', 72, 336);

    ALTER TABLE work_orders ADD COLUMN responded_at TEXT;
    ALTER TABLE work_orders ADD COLUMN respond_due_at TEXT;
    ALTER TABLE work_orders ADD COLUMN finish_due_at TEXT;
    CREATE INDEX idx_work_orders_finish_due ON work_orders(finish_due_at);
  `);
  // Existing work orders: due times from when they were opened, using the
  // portfolio targets. Ones already past "new" count as answered when opened,
  // since when they were really answered is not known.
  db.exec(`
    UPDATE work_orders SET
      respond_due_at = datetime(created_at, '+' || (SELECT respond_hours FROM maintenance_sla_targets t WHERE t.property_id IS NULL AND t.priority = work_orders.priority) || ' hours'),
      finish_due_at  = datetime(created_at, '+' || (SELECT finish_hours  FROM maintenance_sla_targets t WHERE t.property_id IS NULL AND t.priority = work_orders.priority) || ' hours'),
      responded_at   = CASE WHEN status = 'new' THEN NULL ELSE created_at END;
  `);
};
