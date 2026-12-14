'use strict';
// Loans: a property can carry more than one loan (first mortgage, second
// mortgage, line of credit, seller note). The single set of mortgage fields on
// properties becomes the first loan, so nothing typed in before is lost. The
// old columns stay in place (and keep their values) for API clients that read
// them.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;
  const money = (col) => `${col} INTEGER CHECK (${col} IS NULL OR ${col} >= 0)`;
  db.exec(`
    CREATE TABLE loans (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id     INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      lender          TEXT    NOT NULL,
      loan_number     TEXT    NOT NULL DEFAULT '',
      kind            TEXT    NOT NULL DEFAULT 'fixed'
                      CHECK (kind IN ('fixed', 'adjustable', 'interest_only', 'balloon', 'line_of_credit', 'seller', 'other')),
      lien_position   INTEGER NOT NULL DEFAULT 1 CHECK (lien_position BETWEEN 1 AND 9),
      ${money('original_amount_cents')},
      ${money('balance_cents')},
      balance_as_of   TEXT    ${isDate('balance_as_of')},
      rate_pct        REAL    CHECK (rate_pct IS NULL OR (rate_pct >= 0 AND rate_pct <= 100)),
      ${money('payment_cents')},
      ${money('escrow_cents')},
      start_on        TEXT    ${isDate('start_on')},
      maturity_on     TEXT    ${isDate('maturity_on')},
      rate_resets_on  TEXT    ${isDate('rate_resets_on')},
      status          TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paid_off', 'refinanced')),
      notes           TEXT    NOT NULL DEFAULT '',
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_loans_property ON loans(property_id, status);
    CREATE INDEX idx_loans_maturity ON loans(maturity_on) WHERE status = 'active';

    INSERT INTO loans (property_id, lender, balance_cents, rate_pct, payment_cents, notes)
      SELECT id, COALESCE(NULLIF(trim(mortgage_lender), ''), 'Mortgage'), mortgage_balance_cents, mortgage_rate_pct, mortgage_payment_cents,
             'Moved from the property''s mortgage fields.'
      FROM properties
      WHERE NULLIF(trim(COALESCE(mortgage_lender, '')), '') IS NOT NULL OR mortgage_balance_cents IS NOT NULL
         OR mortgage_payment_cents IS NOT NULL OR mortgage_rate_pct IS NOT NULL;
  `);
  createAuditTriggers(db, 'loans');
};
