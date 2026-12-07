'use strict';
// Tiny migration runner. Migrations live in /migrations as NNN_name.sql or
// NNN_name.js (exporting `up(db, ctx)`). Each runs once, inside a transaction,
// and is recorded in schema_migrations. A backup copy of the database is made
// before any pending migration runs on a database that already holds data.

const fs = require('node:fs');
const path = require('node:path');

const { registerAuditFunctions } = require('./audit');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

function listMigrations() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.(sql|js)$/.test(f))
    .sort()
    .map((file) => ({ version: parseInt(file, 10), file }));
}

function migrate(db, { dataDir, defaultOwnerEmail, log = () => {} } = {}) {
  registerAuditFunctions(db); // audit triggers call these
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  const pending = listMigrations().filter((m) => !applied.has(m.version));
  if (pending.length === 0) return [];

  const hasData = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get();
  if (hasData && dataDir) {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `before-migration-${pending[0].version}-${stamp}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    log(`Backed up database to ${file}`);
  }

  for (const m of pending) {
    const full = path.join(MIGRATIONS_DIR, m.file);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (m.file.endsWith('.sql')) db.exec(fs.readFileSync(full, 'utf8'));
      else require(full)(db, { defaultOwnerEmail });
      db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.file);
      db.exec('COMMIT');
      log(`Applied migration ${m.file}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${m.file} failed: ${err.message}`);
    }
  }
  return pending.map((m) => m.file);
}

module.exports = { migrate, listMigrations };
