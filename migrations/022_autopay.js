'use strict';
// Autopay: tenants save a bank account with the payment provider (Stripe ACH)
// and rent is pulled on a set day each month. Additive: three new tables.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE payment_customers (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider    TEXT    NOT NULL,
      customer_id TEXT    NOT NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, provider)
    );

    CREATE TABLE autopay_enrollments (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id          INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider          TEXT    NOT NULL DEFAULT 'stripe',
      status            TEXT    NOT NULL DEFAULT 'pending_setup' CHECK (status IN ('pending_setup', 'active', 'paused', 'cancelled')),
      setup_session_id  TEXT    UNIQUE,
      payment_method_id TEXT,
      bank_name         TEXT,
      last4             TEXT,
      pay_day           INTEGER NOT NULL DEFAULT 1 CHECK (pay_day BETWEEN 1 AND 28),
      max_cents         INTEGER NOT NULL CHECK (max_cents > 0),
      failures          INTEGER NOT NULL DEFAULT 0,
      paused_reason     TEXT,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      cancelled_at      TEXT
    );
    CREATE UNIQUE INDEX idx_autopay_live_lease ON autopay_enrollments(lease_id, user_id) WHERE status IN ('pending_setup', 'active', 'paused');
    CREATE INDEX idx_autopay_status ON autopay_enrollments(status, pay_day);

    CREATE TABLE autopay_attempts (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      enrollment_id      INTEGER NOT NULL REFERENCES autopay_enrollments(id) ON DELETE CASCADE,
      lease_id           INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      run_on             TEXT    NOT NULL,
      amount_cents       INTEGER NOT NULL DEFAULT 0,
      status             TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'skipped')),
      provider_intent_id TEXT    UNIQUE,
      payment_id         INTEGER REFERENCES payments(id),
      note               TEXT,
      created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (enrollment_id, run_on)
    );
    CREATE INDEX idx_autopay_attempts_lease ON autopay_attempts(lease_id, id);
  `);
  createAuditTriggers(db, 'autopay_enrollments');
  createAuditTriggers(db, 'autopay_attempts');
};
