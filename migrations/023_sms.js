'use strict';
// Text messages (an adapter for Twilio). Additive: people opt in with a phone
// number; texts wait in an outbox and go out outside quiet hours. Replies of
// STOP / START / HELP are recorded by keyword only (never the message text).
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE sms_contacts (
      user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      phone           TEXT    NOT NULL CHECK (phone GLOB '+[1-9]*' AND length(phone) BETWEEN 9 AND 16),
      consent_at      TEXT    NOT NULL,
      consent_version TEXT    NOT NULL,
      consent_ip      TEXT,
      opted_out_at    TEXT,
      opt_out_source  TEXT    CHECK (opt_out_source IS NULL OR opt_out_source IN ('settings', 'reply', 'staff')),
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_sms_contacts_phone ON sms_contacts(phone);

    CREATE TABLE sms_outbox (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
      to_phone    TEXT    NOT NULL,
      kind        TEXT    NOT NULL,
      body        TEXT    NOT NULL,
      status      TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'cancelled', 'expired')),
      attempts    INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT,
      error       TEXT,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      sent_at     TEXT
    );
    CREATE INDEX idx_sms_outbox_status ON sms_outbox(status, id);

    CREATE TABLE sms_inbound (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      from_phone  TEXT    NOT NULL,
      keyword     TEXT    NOT NULL CHECK (keyword IN ('stop', 'start', 'help', 'other')),
      matched     INTEGER NOT NULL DEFAULT 0,
      received_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `);
  createAuditTriggers(db, 'sms_contacts');
};
