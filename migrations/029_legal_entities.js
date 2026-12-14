'use strict';
// Legal entities: an owner that is an LLC, corporation, partnership or trust
// gets its formation details, the date its annual report is due (with
// reminders), its currency, the holding company above it, and the 1099 payer
// it files under. Additive: optional columns on owners only.
module.exports = function up(db) {
  db.exec(`
    ALTER TABLE owners ADD COLUMN formation_state TEXT;
    ALTER TABLE owners ADD COLUMN formed_on TEXT;
    ALTER TABLE owners ADD COLUMN registered_agent TEXT;
    ALTER TABLE owners ADD COLUMN annual_report_due_on TEXT;
    ALTER TABLE owners ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3);
    ALTER TABLE owners ADD COLUMN parent_owner_id INTEGER REFERENCES owners(id) ON DELETE SET NULL;
    ALTER TABLE owners ADD COLUMN tax_payer_id INTEGER REFERENCES tax_payers(id) ON DELETE SET NULL;
    ALTER TABLE owners ADD COLUMN entity_notes TEXT NOT NULL DEFAULT '';
    CREATE INDEX idx_owners_parent ON owners(parent_owner_id);
  `);
};
