'use strict';
// CSV import of properties and units: each upload is kept between the preview
// and the import (forms stay small), and is a record of who imported what.
// Previews that were never imported are cleared after two days.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE import_batches (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      resource       TEXT    NOT NULL CHECK (resource IN ('properties', 'units')),
      file_name      TEXT    NOT NULL DEFAULT '',
      csv_text       TEXT    NOT NULL,
      row_count      INTEGER NOT NULL DEFAULT 0,
      status         TEXT    NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'imported')),
      created_count  INTEGER NOT NULL DEFAULT 0,
      updated_count  INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      imported_at    TEXT
    );
    CREATE INDEX idx_import_batches_user ON import_batches(user_id, created_at);
  `);
};
