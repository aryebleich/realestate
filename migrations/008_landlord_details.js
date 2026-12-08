'use strict';
// What an owner tracks about each property and each resident.
//
// Additive: optional columns only, so existing rows and API clients are
// unaffected. Money is stored in cents; dates as YYYY-MM-DD.
module.exports = function up(db) {
  const money = (name) => `ALTER TABLE properties ADD COLUMN ${name} INTEGER CHECK (${name} IS NULL OR ${name} >= 0);`;
  const payer = (name) => `ALTER TABLE properties ADD COLUMN ${name} TEXT CHECK (${name} IS NULL OR ${name} IN ('tenant', 'owner', 'not_applicable'));`;
  db.exec(`
    ${money('purchase_price_cents')}
    ALTER TABLE properties ADD COLUMN purchase_date TEXT;
    ${money('estimated_value_cents')}
    ALTER TABLE properties ADD COLUMN mortgage_lender TEXT;
    ${money('mortgage_balance_cents')}
    ${money('mortgage_payment_cents')}
    ALTER TABLE properties ADD COLUMN mortgage_rate_pct REAL CHECK (mortgage_rate_pct IS NULL OR (mortgage_rate_pct >= 0 AND mortgage_rate_pct <= 100));
    ${money('property_tax_annual_cents')}
    ALTER TABLE properties ADD COLUMN property_tax_due_on TEXT;
    ALTER TABLE properties ADD COLUMN insurance_carrier TEXT;
    ALTER TABLE properties ADD COLUMN insurance_policy_number TEXT;
    ${money('insurance_premium_annual_cents')}
    ALTER TABLE properties ADD COLUMN insurance_renews_on TEXT;
    ALTER TABLE properties ADD COLUMN hoa_name TEXT;
    ${money('hoa_fee_monthly_cents')}
    ${payer('water_paid_by')}
    ${payer('electric_paid_by')}
    ${payer('gas_paid_by')}
    ${payer('trash_paid_by')}
    ALTER TABLE properties ADD COLUMN parking TEXT;

    ALTER TABLE residents ADD COLUMN emergency_contact_name TEXT;
    ALTER TABLE residents ADD COLUMN emergency_contact_phone TEXT;
    ALTER TABLE residents ADD COLUMN pets TEXT;
    ALTER TABLE residents ADD COLUMN vehicles TEXT;
  `);
};
