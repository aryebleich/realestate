'use strict';
// Fills an EMPTY database with a made-up portfolio for trying the platform.
//   npm run demo -- --yes [--properties 100] [--seed 7]
// Point DATA_DIR at a separate folder first, e.g.
//   DATA_DIR=./demo-data npm run demo -- --yes && DATA_DIR=./demo-data npm start
// It refuses to run when the database already has properties, so it can never
// mix fake records into real ones. Records are owned by the site's default
// owner account (an admin); sign in as an admin to see everything.
const store = require('../db');
const R = require('../lib/resources');
const demo = require('../lib/demo');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
if (!args.includes('--yes')) {
  console.error('This adds about 7 units per property of made-up data. Run again with --yes to go ahead (use a separate DATA_DIR).');
  process.exit(1);
}
const { n } = store.db.prepare('SELECT COUNT(*) AS n FROM properties').get();
if (n > 0) {
  console.error(`This database already has ${n} propert${n === 1 ? 'y' : 'ies'}. Demo data only goes into an empty database: set DATA_DIR to a new folder.`);
  process.exit(2);
}
const properties = Number.parseInt(opt('properties', '100'), 10);
const seed = Number.parseInt(opt('seed', '7'), 10);
if (!(properties >= 1 && properties <= 1000)) { console.error('--properties: 1 to 1000.'); process.exit(1); }
const userId = store.defaultOwnerId();
const user = store.getUser(userId);
if (user.role !== 'admin') store.setUserRole(userId, 'admin');
const started = Date.now();
const counts = demo.build({ ax: R.accessFor({ ...user, role: 'admin' }), userId, properties, seed });
console.log(`Demo data added in ${((Date.now() - started) / 1000).toFixed(1)}s:`);
for (const [k, v] of Object.entries(counts)) console.log(`  ${k.replace(/_/g, ' ')}: ${v}`);
