'use strict';
// MLS feed configuration, read from environment variables only.
//
// One feed:      MLS_PROVIDER, MLS_BOARD, MLS_BASE_URL, MLS_CLIENT_ID, ...
// Several feeds: MLS_FEEDS=austin,denver, then MLS_AUSTIN_PROVIDER, MLS_AUSTIN_BOARD, ...
//
// Board rules (field mapping, statuses, IDX display rules, photo and retention
// rules) come from config/mls-boards/<board>.json on top of reso-default.json.

const fs = require('node:fs');
const path = require('node:path');

const BOARD_DIR = path.join(__dirname, '..', '..', 'config', 'mls-boards');
/** Optional extra folder of board files (checked first), e.g. outside the repository. */
const EXTRA_BOARD_DIR = process.env.MLS_BOARD_DIR || '';
const SETTINGS = ['PROVIDER', 'NAME', 'BOARD', 'BASE_URL', 'DATASET', 'TOKEN_URL', 'SCOPE', 'CLIENT_ID', 'CLIENT_SECRET', 'ACCESS_TOKEN', 'FILE'];
/** Settings that are secrets: never shown, logged or stored in the database. */
const SECRET_SETTINGS = ['CLIENT_SECRET', 'ACCESS_TOKEN'];

function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isPlainObject(v) && isPlainObject(a[k]) ? deepMerge(a[k], v) : v;
  return out;
}

const boardCache = new Map();
function loadBoard(name = 'reso-default') {
  if (!/^[a-z0-9_-]{1,60}$/.test(name)) throw new Error(`Invalid MLS board name "${name}"`);
  if (boardCache.has(name)) return boardCache.get(name);
  const base = JSON.parse(fs.readFileSync(path.join(BOARD_DIR, 'reso-default.json'), 'utf8'));
  let board = base;
  if (name !== 'reso-default') {
    const extra = EXTRA_BOARD_DIR && path.join(EXTRA_BOARD_DIR, `${name}.json`);
    const file = extra && fs.existsSync(extra) ? extra : path.join(BOARD_DIR, `${name}.json`);
    if (!fs.existsSync(file)) throw new Error(`No mapping file for MLS board "${name}" (expected config/mls-boards/${name}.json)`);
    board = deepMerge(base, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  board.key = name;
  boardCache.set(name, board);
  return board;
}

function feedsFromEnv(env = process.env) {
  const keys = String(env.MLS_FEEDS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const list = keys.length ? keys : (env.MLS_PROVIDER ? ['default'] : []);
  return list.map((key) => {
    if (!/^[a-z0-9_]{1,40}$/.test(key)) throw new Error(`Invalid MLS feed key "${key}" (use a-z, 0-9, _)`);
    const prefix = keys.length ? `MLS_${key.toUpperCase()}_` : 'MLS_';
    const get = (s) => (env[prefix + s] || '').trim();
    const cfg = {
      key,
      provider: get('PROVIDER').toLowerCase(),
      name: get('NAME') || (key === 'default' ? 'MLS' : key),
      board: get('BOARD') || 'reso-default',
      baseUrl: get('BASE_URL'),
      dataset: get('DATASET'),
      tokenUrl: get('TOKEN_URL'),
      scope: get('SCOPE'),
      clientId: get('CLIENT_ID'),
      clientSecret: get('CLIENT_SECRET'),
      accessToken: get('ACCESS_TOKEN'),
      file: get('FILE'),
    };
    return cfg;
  }).filter((c) => c.provider);
}

function mlsSettings(env = process.env) {
  const minutes = parseInt(env.MLS_SYNC_MINUTES, 10);
  return {
    feeds: feedsFromEnv(env),
    syncMinutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : 30,
    fullSyncDays: Math.max(1, parseInt(env.MLS_FULL_SYNC_DAYS, 10) || 7),
    photoBatch: Math.max(0, parseInt(env.MLS_PHOTO_BATCH, 10) || 300),
    webhookSecret: env.MLS_WEBHOOK_SECRET || '',
  };
}

/** Feed settings without secrets, for logs and pages. */
function publicFeedConfig(cfg) {
  const out = { ...cfg };
  for (const s of SECRET_SETTINGS) {
    const k = s.toLowerCase().replace(/_([a-z])/g, (m, c) => c.toUpperCase());
    out[k] = cfg[k] ? 'set' : '';
  }
  out.clientId = cfg.clientId ? 'set' : '';
  return out;
}

module.exports = { loadBoard, feedsFromEnv, mlsSettings, publicFeedConfig, SETTINGS, SECRET_SETTINGS, deepMerge };
