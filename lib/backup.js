'use strict';
// Database backups. A backup is a consistent snapshot (SQLite VACUUM INTO,
// safe while the app runs), checked by opening it and running SQLite's
// integrity check, then gzipped. Kept: the newest 7 daily, the newest of each
// of the last 4 weeks and 6 months, manual ones for 30 days (at most 10), and
// the newest 5 copies taken before a database update. Photos and documents
// (the uploads folder) are not inside; the server's nightly folder copy keeps
// those. Off-site copies come with the object storage adapter.
//
// Files live in BACKUP_DIR (default: the data folder's backups/). A small
// .json file next to each backup records its check.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const store = require('../db');

const KEEP = { daily: 7, weekly: 4, monthly: 6, manualDays: 30, manualMax: 10, migration: 5 };
const NAME = /^db-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z-(daily|manual)\.db\.gz$/;
const MIGRATION = /^before-migration-\d+-.+\.db$/;

const dir = () => process.env.BACKUP_DIR || path.join(store.DATA_DIR, 'backups');
const enabled = () => process.env.BACKUPS !== 'off';

/** Opens a database file read-only and checks it. */
function check(file) {
  let d;
  try {
    d = new DatabaseSync(file, { readOnly: true });
    const integrity = d.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
    const count = (t) => { try { return d.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch { return null; } };
    const version = (() => { try { return d.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v; } catch { return null; } })();
    const ok = integrity.length === 1 && integrity[0] === 'ok';
    return { ok, integrity: ok ? 'ok' : integrity.slice(0, 3).join('; ').slice(0, 300), version, counts: { properties: count('properties'), units: count('units'), leases: count('leases'), journal_lines: count('journal_lines') } };
  } catch (e) {
    return { ok: false, integrity: `cannot open: ${e.message}`.slice(0, 300), version: null, counts: {} };
  } finally {
    if (d) d.close();
  }
}

const sidecar = (file) => `${file}.json`;
const readInfo = (file) => { try { return JSON.parse(fs.readFileSync(sidecar(file), 'utf8')); } catch { return null; } };
const writeInfo = (file, info) => fs.writeFileSync(sidecar(file), JSON.stringify(info));

/** Takes a backup now. kind: daily (the scheduler) or manual. */
async function create({ kind = 'manual' } = {}) {
  if (!['daily', 'manual'].includes(kind)) throw new Error('kind: daily or manual');
  const d = dir();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  const name = `db-${stamp}Z-${kind}.db.gz`;
  const tmp = path.join(d, `.tmp-${process.pid}-${Date.now()}.db`);
  const final = path.join(d, name);
  try {
    store.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const result = check(tmp);
    if (!result.ok) throw new Error(`the snapshot failed its check (${result.integrity})`);
    await pipeline(fs.createReadStream(tmp), zlib.createGzip({ level: 6 }), fs.createWriteStream(final, { mode: 0o600 }));
    const info = { name, kind, created_at: new Date().toISOString(), size: fs.statSync(final).size, raw_size: fs.statSync(tmp).size, check: { ...result, at: new Date().toISOString() } };
    writeInfo(final, info);
    return info;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Unzips a backup to a temporary file, checks it and records the result (a restore test). */
async function verify(name) {
  const file = resolve(name);
  if (!file) throw Object.assign(new Error('No such backup.'), { status: 404 });
  const tmp = path.join(dir(), `.verify-${process.pid}-${Date.now()}.db`);
  try {
    if (file.endsWith('.gz')) await pipeline(fs.createReadStream(file), zlib.createGunzip(), fs.createWriteStream(tmp));
    else fs.copyFileSync(file, tmp);
    const result = { ...check(tmp), at: new Date().toISOString() };
    const info = readInfo(file) || { name, kind: MIGRATION.test(name) ? 'migration' : 'unknown', size: fs.statSync(file).size };
    info.check = result;
    writeInfo(file, info);
    return result;
  } catch (e) {
    const result = { ok: false, integrity: `cannot read: ${e.message}`.slice(0, 300), at: new Date().toISOString() };
    return result;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** A backup's full path, only for names this module makes (never a path from outside). */
function resolve(name) {
  const n = String(name || '');
  if (!(NAME.test(n) || MIGRATION.test(n))) return null;
  const file = path.join(dir(), n);
  return fs.existsSync(file) ? file : null;
}

/** All backups, newest first. */
function list() {
  let names = [];
  try { names = fs.readdirSync(dir()); } catch { return []; }
  return names.filter((n) => NAME.test(n) || MIGRATION.test(n)).map((n) => {
    const file = path.join(dir(), n);
    const st = fs.statSync(file);
    const m = n.match(NAME);
    const info = readInfo(file) || {};
    return {
      name: n, kind: m ? m[5] : 'migration', size: st.size,
      created_at: info.created_at || (m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z` : st.mtime.toISOString()),
      check: info.check || null,
    };
  }).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

const isoWeek = (iso) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return `${d.getUTCFullYear()}-W${1 + Math.round(((d - firstThu) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7)}`;
};

/** Which backups to keep, by the rules at the top. Returns the names to delete. */
function plan(items, now = new Date()) {
  const keep = new Set();
  const scheduled = items.filter((b) => b.kind === 'daily');
  scheduled.slice(0, KEEP.daily).forEach((b) => keep.add(b.name));
  const firstOf = (keyFn, limit) => {
    const seen = new Set();
    for (const b of scheduled) {
      const k = keyFn(b.created_at);
      if (seen.has(k)) continue;
      seen.add(k);
      if (seen.size > limit) break;
      keep.add(b.name);
    }
  };
  firstOf(isoWeek, KEEP.weekly);
  firstOf((s) => s.slice(0, 7), KEEP.monthly);
  const cutoff = new Date(now.getTime() - KEEP.manualDays * 86400000).toISOString();
  items.filter((b) => b.kind === 'manual' && b.created_at >= cutoff).slice(0, KEEP.manualMax).forEach((b) => keep.add(b.name));
  items.filter((b) => b.kind === 'migration').slice(0, KEEP.migration).forEach((b) => keep.add(b.name));
  return items.filter((b) => !keep.has(b.name)).map((b) => b.name);
}

function rotate(now = new Date()) {
  const gone = plan(list(), now);
  for (const n of gone) {
    const file = path.join(dir(), n);
    fs.rmSync(file, { force: true });
    fs.rmSync(sidecar(file), { force: true });
  }
  return gone.length;
}

/** The scheduler's daily job: a backup, then rotation. */
async function daily() {
  if (!enabled()) return 'off';
  const info = await create({ kind: 'daily' });
  return { size: info.size, removed: rotate() };
}

/** Monthly restore test: unzip and check the newest scheduled backup. */
async function restoreTest() {
  if (!enabled()) return 'off';
  const newest = list().find((b) => b.kind === 'daily' || b.kind === 'manual');
  if (!newest) return 'no backups yet';
  const r = await verify(newest.name);
  if (!r.ok) throw new Error(`restore test failed for the newest backup: ${r.integrity}`);
  return { name: newest.name, ok: true };
}

/** Summary for the page: newest backup, newest check, total size. */
function summary() {
  const items = list();
  const lastCheck = items.map((b) => b.check).filter(Boolean).sort((a, b) => (a.at < b.at ? 1 : -1))[0] || null;
  return { items, newest: items[0] || null, lastCheck, total: items.reduce((s, b) => s + b.size, 0), dir: dir(), enabled: enabled() };
}

module.exports = { KEEP, dir, enabled, check, create, verify, resolve, list, plan, rotate, daily, restoreTest, summary, isoWeek };
