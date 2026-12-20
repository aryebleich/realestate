'use strict';
// Separate books per legal entity (lib/books): each property's ledger belongs
// to the owner whose books it is kept in. Filled in where the answer is clear:
// the property's only owner, or an owner holding more than half.
module.exports = function up(db) {
  db.exec(`
    ALTER TABLE properties ADD COLUMN books_owner_id INTEGER REFERENCES owners(id) ON DELETE SET NULL;
    CREATE INDEX idx_properties_books_owner ON properties(books_owner_id);
    UPDATE properties SET books_owner_id = (
      SELECT po.owner_id FROM property_ownerships po WHERE po.property_id = properties.id
        AND (po.ownership_pct > 50 OR (SELECT COUNT(*) FROM property_ownerships x WHERE x.property_id = properties.id) = 1)
      ORDER BY po.ownership_pct DESC LIMIT 1);
  `);
};
