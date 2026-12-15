'use strict';
// Personal calendar events (resource my_events): each person's own dates,
// seen only by them, shown on their calendar and subscription link, with an
// optional reminder.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE my_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      title         TEXT    NOT NULL,
      starts_on     TEXT    NOT NULL CHECK (starts_on = date(starts_on)),
      start_time    TEXT    CHECK (start_time IS NULL OR start_time GLOB '[0-2][0-9]:[0-5][0-9]'),
      ends_on       TEXT    CHECK (ends_on IS NULL OR ends_on = date(ends_on)),
      property_id   INTEGER REFERENCES properties(id) ON DELETE SET NULL,
      remind        TEXT    NOT NULL DEFAULT 'none' CHECK (remind IN ('none', 'on_the_day', '1_day_before', '2_days_before', '1_week_before')),
      reminded_at   TEXT,
      notes         TEXT,
      created_by    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_my_events_user ON my_events(created_by, starts_on);
    CREATE INDEX idx_my_events_remind ON my_events(remind, reminded_at, starts_on);
  `);
};
