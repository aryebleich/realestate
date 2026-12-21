'use strict';
// A record of every QuickBooks Online / Xero file export (lib/acct-export), so
// the export page can warn before the same journal entries are exported twice.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE accounting_exports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      book_key   TEXT    NOT NULL,
      book_name  TEXT    NOT NULL,
      target     TEXT    NOT NULL CHECK (target IN ('qbo', 'xero')),
      kind       TEXT    NOT NULL CHECK (kind IN ('accounts', 'journal')),
      from_date  TEXT,
      to_date    TEXT,
      item_count INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_accounting_exports_book ON accounting_exports(book_key, target, kind);
  `);
};
