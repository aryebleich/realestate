'use strict';
// Commercial lease terms: lease type, recurring charges (NNN, CAM, tax,
// insurance, parking...), a rent schedule for escalations, stepped and free
// rent, and critical dates (options, notice deadlines).
//
// Additive: new columns are optional and new tables are empty, so existing
// leases keep billing exactly as before. Existing leases get a lease type
// from their end date (fixed term or month to month).
const { createAuditTriggers } = require('../lib/audit');
const DATE = (c) => `CHECK (${c} IS NULL OR (${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'))`;

module.exports = function up(db) {
  db.exec(`
    ALTER TABLE leases ADD COLUMN lease_type TEXT CHECK (lease_type IS NULL OR lease_type IN
      ('residential_fixed', 'month_to_month', 'gross', 'modified_gross', 'nnn', 'percentage'));
    ALTER TABLE leases ADD COLUMN rentable_sqft INTEGER CHECK (rentable_sqft IS NULL OR rentable_sqft >= 0);
    ALTER TABLE leases ADD COLUMN pro_rata_share_pct REAL CHECK (pro_rata_share_pct IS NULL OR (pro_rata_share_pct >= 0 AND pro_rata_share_pct <= 100));
    UPDATE leases SET lease_type = CASE WHEN end_date IS NULL THEN 'month_to_month' ELSE 'residential_fixed' END;

    CREATE TABLE lease_recurring_charges (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id     INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      category     TEXT    NOT NULL CHECK (category IN ('cam', 'tax', 'insurance', 'parking', 'storage', 'pet', 'utility', 'trash', 'amenity', 'other')),
      description  TEXT    NOT NULL DEFAULT '',
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      frequency    TEXT    NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('monthly', 'quarterly', 'annually')),
      start_date   TEXT    NOT NULL ${DATE('start_date')},
      end_date     TEXT    ${DATE('end_date')},
      active       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      CHECK (end_date IS NULL OR end_date >= start_date)
    );
    CREATE INDEX idx_recurring_lease ON lease_recurring_charges(lease_id);
    -- Where a charge came from, and what it is for beyond its kind.
    ALTER TABLE charges ADD COLUMN category TEXT;
    ALTER TABLE charges ADD COLUMN recurring_id INTEGER REFERENCES lease_recurring_charges(id) ON DELETE SET NULL;
    CREATE UNIQUE INDEX uq_charges_recurring_period ON charges(recurring_id, period) WHERE recurring_id IS NOT NULL AND status != 'void';

    -- Rent changes on a date: a fixed new rent (stepped or free rent), a % increase or a $ increase.
    CREATE TABLE lease_rent_steps (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id       INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      effective_date TEXT    NOT NULL ${DATE('effective_date')} CHECK (substr(effective_date, 9, 2) = '01'),
      method         TEXT    NOT NULL CHECK (method IN ('fixed', 'percent', 'amount')),
      value          REAL    NOT NULL CHECK (value >= 0),
      note           TEXT    NOT NULL DEFAULT '',
      applied_at     TEXT,
      rent_before_cents INTEGER,
      rent_after_cents  INTEGER,
      created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (lease_id, effective_date)
    );

    CREATE TABLE lease_critical_dates (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id    INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      kind        TEXT    NOT NULL CHECK (kind IN ('renewal_option', 'notice_deadline', 'termination_option', 'expansion_option',
                    'right_of_first_refusal', 'rent_review', 'coi_due', 'cam_reconciliation', 'other')),
      due_date    TEXT    NOT NULL ${DATE('due_date')},
      remind_days INTEGER NOT NULL DEFAULT 60 CHECK (remind_days BETWEEN 0 AND 365),
      description TEXT    NOT NULL DEFAULT '',
      status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'waived')),
      notified_at TEXT,
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_critical_dates_due ON lease_critical_dates(due_date) WHERE status = 'open';
  `);

  // Income accounts for what commercial tenants reimburse.
  const add = db.prepare("INSERT OR IGNORE INTO gl_accounts (code, name, type, system_key) VALUES (?, ?, 'income', ?)");
  for (const [code, name, key] of [
    ['4400', 'CAM recoveries', 'cam_recovery'], ['4410', 'Property tax recoveries', 'tax_recovery'],
    ['4420', 'Insurance recoveries', 'insurance_recovery'], ['4430', 'Parking and storage income', 'parking'],
    ['4500', 'Percentage rent', 'percentage_rent'],
  ]) add.run(code, name, key);

  // Every change is in the audit log, including the new lease columns.
  for (const t of ['leases', 'charges', 'lease_recurring_charges', 'lease_rent_steps', 'lease_critical_dates']) createAuditTriggers(db, t);
};
