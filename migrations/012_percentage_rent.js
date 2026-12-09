'use strict';
// Percentage rent: terms per lease (rate and breakpoint, natural or fixed, with an
// optional second tier) and the tenant's monthly sales reports.
//
// Additive: new tables only. Overage rent is billed as charges to the existing
// Percentage rent account (4500), so the ledger stays the single source of money.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE lease_pct_rent_terms (
      lease_id          INTEGER PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
      rate_pct          REAL    NOT NULL CHECK (rate_pct > 0 AND rate_pct <= 100),
      breakpoint_type   TEXT    NOT NULL DEFAULT 'natural' CHECK (breakpoint_type IN ('natural', 'fixed')),
      breakpoint_cents  INTEGER CHECK (breakpoint_cents IS NULL OR breakpoint_cents >= 0),
      rate2_pct         REAL    CHECK (rate2_pct IS NULL OR (rate2_pct > 0 AND rate2_pct <= 100)),
      breakpoint2_cents INTEGER CHECK (breakpoint2_cents IS NULL OR breakpoint2_cents >= 0),
      report_due_day    INTEGER NOT NULL DEFAULT 20 CHECK (report_due_day BETWEEN 1 AND 28),
      created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      CHECK (breakpoint_type = 'natural' OR breakpoint_cents IS NOT NULL)
    );

    CREATE TABLE lease_sales_reports (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id          INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      period            TEXT    NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
      gross_sales_cents INTEGER NOT NULL CHECK (gross_sales_cents >= 0),
      exclusions_cents  INTEGER NOT NULL DEFAULT 0 CHECK (exclusions_cents >= 0 AND exclusions_cents <= gross_sales_cents),
      notes             TEXT    NOT NULL DEFAULT '',
      reported_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (lease_id, period)
    );
  `);
  for (const t of ['lease_pct_rent_terms', 'lease_sales_reports']) createAuditTriggers(db, t);
};
