'use strict';
// Live sync of an entity's books to QuickBooks Online (and later Xero):
// the connection (tokens kept encrypted in their own table, outside the audit
// trail), how our accounts match theirs, and which journal entries were sent,
// so an entry is never sent twice.
module.exports = function up(db) {
  db.exec(`
    CREATE TABLE accounting_connections (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      provider      TEXT    NOT NULL CHECK (provider IN ('qbo', 'xero')),
      owner_id      INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
      status        TEXT    NOT NULL DEFAULT 'linking' CHECK (status IN ('linking', 'active', 'needs_login', 'disconnected')),
      oauth_state   TEXT,
      remote_id     TEXT,
      company_name  TEXT,
      accounts_json TEXT,
      start_on      TEXT,
      last_sync_at  TEXT,
      last_error    TEXT,
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX uq_accounting_connections_open ON accounting_connections(provider, owner_id) WHERE status != 'disconnected';
    CREATE TABLE accounting_connection_secrets (
      connection_id      INTEGER PRIMARY KEY REFERENCES accounting_connections(id) ON DELETE CASCADE,
      refresh_enc        TEXT NOT NULL,
      access_enc         TEXT,
      access_expires_at  INTEGER
    );
    CREATE TABLE accounting_account_map (
      connection_id INTEGER NOT NULL REFERENCES accounting_connections(id) ON DELETE CASCADE,
      gl_account_id INTEGER NOT NULL REFERENCES gl_accounts(id) ON DELETE CASCADE,
      remote_id     TEXT    NOT NULL,
      remote_name   TEXT    NOT NULL DEFAULT '',
      PRIMARY KEY (connection_id, gl_account_id)
    );
    CREATE TABLE accounting_sync_entries (
      connection_id INTEGER NOT NULL REFERENCES accounting_connections(id) ON DELETE CASCADE,
      entry_id      INTEGER NOT NULL REFERENCES journal_entries(id),
      status        TEXT    NOT NULL CHECK (status IN ('sent', 'failed')),
      remote_id     TEXT,
      error         TEXT,
      attempts      INTEGER NOT NULL DEFAULT 1,
      synced_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (connection_id, entry_id)
    );
  `);
};
