'use strict';
// Private calendar subscription links (lib/calendar-feed): one per person,
// stored only as a hash. Replacing the link makes the old one stop working.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE calendar_feeds (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      token_hash    TEXT    NOT NULL UNIQUE,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      last_used_at  TEXT,
      use_count     INTEGER NOT NULL DEFAULT 0
    );
  `);
};
