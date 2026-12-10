'use strict';
// Photos and videos on work orders: what the resident reported, and what the
// crew saw before, during and after the job. Additive: one new table. Files
// live on disk next to the other attachments; deleting a work order deletes
// its rows (and the app removes the files).
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE work_order_media (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      stage         TEXT    NOT NULL DEFAULT 'report' CHECK (stage IN ('report', 'before', 'progress', 'after')),
      kind          TEXT    NOT NULL CHECK (kind IN ('photo', 'video')),
      caption       TEXT    NOT NULL DEFAULT '' CHECK (length(caption) <= 200),
      visibility    TEXT    NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'internal')),
      storage_name  TEXT    NOT NULL UNIQUE,
      original_name TEXT    NOT NULL,
      mime_type     TEXT    NOT NULL,
      size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256        TEXT    NOT NULL,
      uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      uploader_role TEXT    NOT NULL CHECK (uploader_role IN ('staff', 'resident', 'vendor')),
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_wo_media_wo ON work_order_media(work_order_id, id);
  `);
  createAuditTriggers(db, 'work_order_media');
};
