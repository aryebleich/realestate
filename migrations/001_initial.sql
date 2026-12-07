-- Baseline: the schema the site shipped with. Uses IF NOT EXISTS so it is a
-- no-op on databases created before migrations existed.
CREATE TABLE IF NOT EXISTS listings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  deal_type     TEXT    NOT NULL CHECK (deal_type IN ('sale', 'rent')),
  property_type TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'sold')),
  price         INTEGER NOT NULL,
  address       TEXT    NOT NULL DEFAULT '',
  city          TEXT    NOT NULL,
  bedrooms      INTEGER NOT NULL DEFAULT 0,
  bathrooms     REAL    NOT NULL DEFAULT 0,
  area_sqft     INTEGER NOT NULL DEFAULT 0,
  year_built    INTEGER,
  description   TEXT    NOT NULL DEFAULT '',
  featured      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS listing_images (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  filename   TEXT    NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS inquiries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL,
  name       TEXT NOT NULL,
  email      TEXT NOT NULL,
  phone      TEXT NOT NULL DEFAULT '',
  message    TEXT NOT NULL,
  handled    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_listings_city   ON listings(city);
CREATE INDEX IF NOT EXISTS idx_listings_price  ON listings(price);
CREATE INDEX IF NOT EXISTS idx_images_listing  ON listing_images(listing_id, position);
