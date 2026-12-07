'use strict';
// Applies pending database migrations (they also run automatically when the
// app starts). Usage: npm run migrate
const store = require('../db');
const rows = store.db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all();
console.log('Database:', store.DATA_DIR);
for (const r of rows) console.log(`  ✔ ${r.name}  (applied ${r.applied_at} UTC)`);
const owner = store.getUser(store.defaultOwnerId());
console.log(`Default owner: ${owner.email} (id ${owner.id}, ${owner.role})`);
