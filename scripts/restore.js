'use strict';
// Restores the database from a backup. Stop the app first.
//   npm run restore -- <backup file name> --yes
// Keeps the current database as backups/before-restore-<time>.db, unpacks and
// checks the backup, then puts it in place. Run "npm run restore -- --list"
// to see the backups. Does not load the app (no migrations run here; they run
// when the app starts again, and bring an older copy up to date).
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
const DB = path.join(DATA_DIR, 'realestate.db');
const OK_NAME = /^(db-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-(daily|manual)\.db\.gz|before-(migration|restore)-[\w.-]+\.db)$/;
const args = process.argv.slice(2);
const fail = (msg, code = 1) => { console.error(msg); process.exit(code); };

if (args.includes('--list') || !args.length) {
  const names = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter((n) => OK_NAME.test(n)).sort().reverse() : [];
  console.log(names.length ? names.join('\n') : `No backups in ${BACKUP_DIR}.`);
  if (!args.length) console.log('\nUsage: npm run restore -- <backup file name> --yes   (stop the app first)');
  process.exit(0);
}
const name = args.find((a) => !a.startsWith('--'));
if (!name || !OK_NAME.test(name)) fail('Give a backup file name from --list (names only, no folders).');
const src = path.join(BACKUP_DIR, name);
if (!fs.existsSync(src)) fail(`No backup called ${name} in ${BACKUP_DIR}.`);
if (!args.includes('--yes')) fail('This replaces ALL current data with the backup. Stop the app, then run again with --yes.');

const check = (file) => {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    const r = d.prepare('PRAGMA integrity_check').all().map((x) => Object.values(x)[0]);
    return r.length === 1 && r[0] === 'ok' ? null : r.slice(0, 3).join('; ');
  } finally { d.close(); }
};

const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
const tmp = path.join(DATA_DIR, `.restore-${stamp}.db`);
try {
  // 1. Unpack and check the backup before touching anything.
  if (name.endsWith('.gz')) fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(src)));
  else fs.copyFileSync(src, tmp);
  const bad = check(tmp);
  if (bad) { fs.rmSync(tmp, { force: true }); fail(`The backup failed its check (${bad}). Nothing was changed.`, 3); }
  // 2. Keep the current database (VACUUM INTO also takes in any write-ahead log).
  if (fs.existsSync(DB)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    const keep = path.join(BACKUP_DIR, `before-restore-${stamp}.db`);
    const cur = new DatabaseSync(DB);
    try { cur.exec(`VACUUM INTO '${keep.replace(/'/g, "''")}'`); } finally { cur.close(); }
    console.log(`Current database kept as ${keep}`);
  }
  // 3. Put the backup in place.
  for (const ext of ['-wal', '-shm']) fs.rmSync(DB + ext, { force: true });
  fs.renameSync(tmp, DB);
  console.log(`Restored ${name}. Start the app again; any newer database updates are applied as it starts.`);
} finally {
  fs.rmSync(tmp, { force: true });
}
