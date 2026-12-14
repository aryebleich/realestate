'use strict';
// Property tax by year (assessed value, bill, two installments with due and
// paid dates, who pays, appeal deadline) and the owner's insurance policies
// per property (carrier, kind, limits, deductible, premium, renewal, agent).
// The property's single tax and insurance fields are copied into a first
// record, so nothing typed in before is lost; those columns stay in place and
// become a summary kept in step by lib/property-costs.js.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;
  const money = (col) => `${col} INTEGER CHECK (${col} IS NULL OR ${col} >= 0)`;
  db.exec(`
    CREATE TABLE property_taxes (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id          INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      tax_year             INTEGER NOT NULL CHECK (tax_year BETWEEN 1900 AND 2200),
      parcel_number        TEXT    NOT NULL DEFAULT '',
      ${money('assessed_value_cents')},
      ${money('bill_cents')},
      ${money('first_amount_cents')},
      first_due_on         TEXT    ${isDate('first_due_on')},
      first_paid_on        TEXT    ${isDate('first_paid_on')},
      ${money('second_amount_cents')},
      second_due_on        TEXT    ${isDate('second_due_on')},
      second_paid_on       TEXT    ${isDate('second_paid_on')},
      paid_by              TEXT    NOT NULL DEFAULT 'owner' CHECK (paid_by IN ('owner', 'escrow', 'tenant')),
      appeal_deadline_on   TEXT    ${isDate('appeal_deadline_on')},
      notes                TEXT    NOT NULL DEFAULT '',
      created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (property_id, tax_year, parcel_number)
    );
    CREATE INDEX idx_property_taxes_property ON property_taxes(property_id, tax_year);

    CREATE TABLE property_policies (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id      INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      carrier          TEXT    NOT NULL,
      policy_number    TEXT    NOT NULL DEFAULT '',
      kind             TEXT    NOT NULL DEFAULT 'property'
                       CHECK (kind IN ('property', 'liability', 'umbrella', 'flood', 'earthquake', 'wind', 'builders_risk', 'other')),
      ${money('coverage_cents')},
      ${money('liability_cents')},
      ${money('deductible_cents')},
      ${money('premium_cents')},
      starts_on        TEXT    ${isDate('starts_on')},
      renews_on        TEXT    ${isDate('renews_on')},
      paid_by          TEXT    NOT NULL DEFAULT 'owner' CHECK (paid_by IN ('owner', 'escrow')),
      agent_name       TEXT    NOT NULL DEFAULT '',
      agent_email      TEXT    NOT NULL DEFAULT '',
      agent_phone      TEXT    NOT NULL DEFAULT '',
      status           TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'cancelled')),
      notes            TEXT    NOT NULL DEFAULT '',
      created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_property_policies_property ON property_policies(property_id, status);
    CREATE INDEX idx_property_policies_renews ON property_policies(renews_on) WHERE status = 'active';

    INSERT INTO property_taxes (property_id, tax_year, bill_cents, first_amount_cents, first_due_on, notes)
      SELECT id, CAST(COALESCE(substr(property_tax_due_on, 1, 4), strftime('%Y', 'now')) AS INTEGER),
             property_tax_annual_cents, CASE WHEN property_tax_due_on IS NOT NULL THEN property_tax_annual_cents END,
             CASE WHEN property_tax_due_on = date(property_tax_due_on) THEN property_tax_due_on END,
             'Moved from the property''s tax fields.'
      FROM properties WHERE property_tax_annual_cents IS NOT NULL OR property_tax_due_on IS NOT NULL;

    INSERT INTO property_policies (property_id, carrier, policy_number, premium_cents, renews_on, notes)
      SELECT id, COALESCE(NULLIF(trim(insurance_carrier), ''), 'Property insurance'), COALESCE(insurance_policy_number, ''),
             insurance_premium_annual_cents, CASE WHEN insurance_renews_on = date(insurance_renews_on) THEN insurance_renews_on END,
             'Moved from the property''s insurance fields.'
      FROM properties
      WHERE NULLIF(trim(COALESCE(insurance_carrier, '')), '') IS NOT NULL OR NULLIF(trim(COALESCE(insurance_policy_number, '')), '') IS NOT NULL
         OR insurance_premium_annual_cents IS NOT NULL OR insurance_renews_on IS NOT NULL;
  `);
  createAuditTriggers(db, 'property_taxes');
  createAuditTriggers(db, 'property_policies');
};
