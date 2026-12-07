'use strict';
// Map location for our own listings (shown on the satellite map).
//
// Purely additive: two optional columns. Sample listings added by the seed
// script get a location; nothing else is changed.
const { createAuditTriggers } = require('../lib/audit');

// Map pins for the seed script's sample listings (matched on exact address and city).
const SAMPLE_LOCATIONS = [
  ['42 Maple Avenue', 'Austin', 30.30994, -97.75631],
  ['310 Congress St, Unit 12B', 'Austin', 30.26520, -97.74425],
  ['88 Shoreline Dr, #704', 'Chicago', 41.88640, -87.61530],
  ['17 Willow Street', 'Boston', 42.35770, -71.07000],
  ['205 Elm St, Apt 3', 'Chicago', 41.90280, -87.63040],
  ['9 Prairie Road', 'Denver', 39.65150, -105.01460],
  ['450 Main Street', 'Denver', 39.75330, -104.99920],
  ['Lot 14, Ridge Lane', 'Denver', 39.69960, -105.24470],
  ['71 Beacon St, Apt 5', 'Boston', 42.35580, -71.06980],
  ['5 Innovation Way', 'Austin', 30.40210, -97.72530],
  ['3 Harbor Point', 'Boston', 42.35070, -71.04150],
  ['640 Oak Park Ave', 'Chicago', 41.88560, -87.79430],
];

module.exports = function up(db) {
  db.exec(`
    ALTER TABLE listings ADD COLUMN latitude  REAL CHECK (latitude  IS NULL OR latitude  BETWEEN -90 AND 90);
    ALTER TABLE listings ADD COLUMN longitude REAL CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180);
  `);
  // The audit trail records every listing column, so it learns the new ones.
  createAuditTriggers(db, 'listings');
  const set = db.prepare('UPDATE listings SET latitude = ?, longitude = ? WHERE address = ? AND city = ? AND latitude IS NULL');
  for (const [address, city, lat, lng] of SAMPLE_LOCATIONS) set.run(lat, lng, address, city);
};

module.exports.SAMPLE_LOCATIONS = SAMPLE_LOCATIONS;
