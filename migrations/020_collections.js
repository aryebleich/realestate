'use strict';
// Tenant debt collection: a collection case per lease (stage, next action,
// who works it, outcome) with a timeline, payment plans that cover the charges
// open when the plan starts and pay them off in installments, and a Bad debt
// expense account for write-offs (posted as lease credits, so they balance and
// can be voided). Additive: new tables and one new ledger account.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE collection_cases (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id              INTEGER NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
      property_id           INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
      status                TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      stage                 TEXT    NOT NULL DEFAULT 'new'
                            CHECK (stage IN ('new', 'contacted', 'promise', 'plan', 'notice', 'agency', 'legal')),
      outcome               TEXT    CHECK (outcome IN ('paid', 'plan_completed', 'settled', 'written_off', 'other')),
      balance_at_open_cents INTEGER NOT NULL DEFAULT 0,
      assigned_to           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      next_action_on        TEXT    CHECK (next_action_on IS NULL OR next_action_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      next_action           TEXT,
      promise_cents         INTEGER CHECK (promise_cents IS NULL OR promise_cents > 0),
      promise_on            TEXT,
      opened_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at            TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT    NOT NULL DEFAULT (datetime('now')),
      closed_at             TEXT
    );
    CREATE UNIQUE INDEX idx_collection_open_lease ON collection_cases(lease_id) WHERE status = 'open';
    CREATE INDEX idx_collection_property ON collection_cases(property_id, status);

    CREATE TABLE collection_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id      INTEGER NOT NULL REFERENCES collection_cases(id) ON DELETE CASCADE,
      kind         TEXT    NOT NULL CHECK (kind IN ('opened', 'note', 'call', 'email', 'text', 'visit', 'promise', 'stage',
                     'plan', 'plan_cancelled', 'plan_defaulted', 'plan_completed', 'missed_installment', 'write_off', 'write_off_void', 'closed', 'reopened')),
      body         TEXT,
      amount_cents INTEGER,
      ref_id       INTEGER,
      user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_collection_events_case ON collection_events(case_id, id);

    CREATE TABLE payment_plans (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id           INTEGER NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
      case_id            INTEGER REFERENCES collection_cases(id) ON DELETE SET NULL,
      total_cents        INTEGER NOT NULL CHECK (total_cents > 0),
      frequency          TEXT    NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly')),
      start_date         TEXT    NOT NULL,
      grace_days         INTEGER NOT NULL DEFAULT 5 CHECK (grace_days BETWEEN 0 AND 30),
      terms              TEXT,
      status             TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'defaulted', 'cancelled')),
      created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      ended_at           TEXT
    );
    CREATE UNIQUE INDEX idx_payment_plan_active ON payment_plans(lease_id) WHERE status = 'active';

    -- The charges a plan covers, and what was left on each when it started.
    CREATE TABLE payment_plan_charges (
      plan_id         INTEGER NOT NULL REFERENCES payment_plans(id) ON DELETE CASCADE,
      charge_id       INTEGER NOT NULL REFERENCES charges(id) ON DELETE RESTRICT,
      covered_cents   INTEGER NOT NULL CHECK (covered_cents > 0),
      PRIMARY KEY (plan_id, charge_id)
    );

    CREATE TABLE payment_plan_installments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id       INTEGER NOT NULL REFERENCES payment_plans(id) ON DELETE CASCADE,
      seq           INTEGER NOT NULL,
      due_date      TEXT    NOT NULL,
      amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
      missed_at     TEXT,
      UNIQUE (plan_id, seq)
    );
  `);
  for (const t of ['collection_cases', 'collection_events', 'payment_plans', 'payment_plan_installments']) createAuditTriggers(db, t);
  if (!db.prepare("SELECT 1 FROM gl_accounts WHERE system_key = 'bad_debt'").get()) {
    let code = 5800;
    while (db.prepare('SELECT 1 FROM gl_accounts WHERE code = ?').get(String(code)) && code < 5899) code += 1;
    db.prepare("INSERT INTO gl_accounts (code, name, type, system_key, description) VALUES (?, 'Bad debt', 'expense', 'bad_debt', 'Tenant balances written off as uncollectable')").run(String(code));
  }
};
