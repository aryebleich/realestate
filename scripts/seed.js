'use strict';
// Adds sample listings so a brand-new site isn't empty. Runs only once per
// database: a marker file stops it re-adding samples you have deleted.
const fs = require('node:fs');
const path = require('node:path');
const store = require('../db');
const { SAMPLE_LOCATIONS } = require('../migrations/005_listing_location');

const marker = path.join(store.DATA_DIR, '.seeded');
const { n } = store.db.prepare('SELECT COUNT(*) AS n FROM listings').get();
if (fs.existsSync(marker) || n > 0) {
  fs.writeFileSync(marker, new Date().toISOString());
  console.log('Database already set up; skipping sample listings.');
  process.exit(0);
}

const samples = [
  ['Sunny family home with garden', 'sale', 'house', 685000, '42 Maple Avenue', 'Austin', 4, 3, 2450, 2008, 1],
  ['Modern downtown loft', 'rent', 'apartment', 2850, '310 Congress St, Unit 12B', 'Austin', 2, 2, 1180, 2017, 1],
  ['Lakeview condo with balcony', 'sale', 'condo', 429000, '88 Shoreline Dr, #704', 'Chicago', 2, 2, 1320, 2012, 1],
  ['Classic brick townhouse', 'sale', 'townhouse', 915000, '17 Willow Street', 'Boston', 3, 2.5, 2100, 1924, 1],
  ['Cozy studio near the park', 'rent', 'apartment', 1650, '205 Elm St, Apt 3', 'Chicago', 0, 1, 520, 1998, 0],
  ['Spacious ranch on one acre', 'sale', 'house', 540000, '9 Prairie Road', 'Denver', 3, 2, 2300, 1985, 1],
  ['Retail space on Main Street', 'rent', 'commercial', 6200, '450 Main Street', 'Denver', 0, 1, 3200, 2001, 0],
  ['Building lot with mountain views', 'sale', 'land', 189000, 'Lot 14, Ridge Lane', 'Denver', 0, 0, 43560, null, 0],
  ['Renovated 3-bed apartment', 'rent', 'apartment', 3900, '71 Beacon St, Apt 5', 'Boston', 3, 2, 1450, 1965, 0],
  ['New-build smart home', 'sale', 'house', 799000, '5 Innovation Way', 'Austin', 5, 4, 3400, 2024, 1],
  ['Waterfront townhouse', 'sale', 'townhouse', 1120000, '3 Harbor Point', 'Boston', 4, 3.5, 2600, 2015, 0],
  ['Garden-level condo', 'rent', 'condo', 2200, '640 Oak Park Ave', 'Chicago', 1, 1, 780, 2005, 0],
];

for (const [title, deal_type, property_type, price, address, city, bedrooms, bathrooms, area_sqft, year_built, featured] of samples) {
  const pin = SAMPLE_LOCATIONS.find(([a, c]) => a === address && c === city);
  store.createListing(store.defaultOwnerId(), {
    title, deal_type, property_type, status: 'active', price, address, city,
    bedrooms, bathrooms, area_sqft, year_built, featured,
    latitude: pin?.[2] ?? null, longitude: pin?.[3] ?? null,
    description:
      `${title} in ${city}. Bright rooms, quality finishes and a great location close to shops, schools and transport.\n\n` +
      'Contact us to arrange a viewing or to ask any questions about this property.',
  });
}
fs.writeFileSync(marker, new Date().toISOString());
console.log(`Added ${samples.length} sample listings.`);
