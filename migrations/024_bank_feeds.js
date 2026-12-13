'use strict';
// Live bank feeds (an adapter for Plaid). Additive: a bank account can be
// linked to one account at the bank; new bank lines arrive in
// bank_transactions next to CSV imports. The provider's access token sits
// encrypted in its own table, outside the audit trail.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE bank_feed_connections (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id     INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
      provider            TEXT    NOT NULL DEFAULT 'plaid',
      status              TEXT    NOT NULL DEFAULT 'linking' CHECK (status IN ('linking', 'choose_account', 'active', 'needs_login', 'error', 'disconnected')),
      link_token          TEXT,
      item_id             TEXT,
      institution         TEXT    NOT NULL DEFAULT '',
      provider_account_id TEXT,
      account_name        TEXT    NOT NULL DEFAULT '',
      account_mask        TEXT    NOT NULL DEFAULT '',
      accounts_json       TEXT,
      start_on            TEXT,
      cursor              TEXT,
      last_synced_at      TEXT,
      last_added          INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      disconnected_at     TEXT
    );
    CREATE UNIQUE INDEX idx_bank_feed_live ON bank_feed_connections(bank_account_id) WHERE status != 'disconnected';

    CREATE TABLE bank_feed_secrets (
      connection_id    INTEGER PRIMARY KEY REFERENCES bank_feed_connections(id) ON DELETE CASCADE,
      access_token_enc TEXT    NOT NULL
    );
  `);
  createAuditTriggers(db, 'bank_feed_connections');
};
