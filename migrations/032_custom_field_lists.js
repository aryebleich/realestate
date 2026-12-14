'use strict';
// Custom fields in lists: an admin can show a field as a column on the list
// page, and values get an index so list filters and search stay quick.
// Additive: one optional flag and one index.
module.exports = function up(db) {
  db.exec(`
    ALTER TABLE custom_field_defs ADD COLUMN in_list INTEGER NOT NULL DEFAULT 0 CHECK (in_list IN (0, 1));
    CREATE INDEX idx_cf_values_field_value ON custom_field_values(field_id, value);
  `);
};
