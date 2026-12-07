'use strict';
// MLS sync engine.
//
//   incremental  changes since the cursor (modification timestamp + listing key)
//   full         every record in the feed; listings missing from it are deleted
//                (MLS license terms: removed listings must go). Runs on a
//                schedule (MLS_FULL_SYNC_DAYS), on request, or on first sync.
//
// The cursor is saved after every page, so an outage mid-run resumes where it
// stopped. Errors are classified (credentials, rate limit, schema, feed) and
// recorded without secrets; failing feeds back off and alert the admins.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db } = require('../../db');
const S = require('./store');
const { createProvider } = require('./providers');
const { mapListing, mapMedia, mapOpenHouse, isDeleted, isoTs } = require('./mapping');
const { MlsError, MlsAuthError, MlsSchemaError } = require('./http');
const mailer = require('../mailer');
const alerts = require('./alerts');

let sharp = null;
try { sharp = require('sharp'); } catch { /* optional: photos are stored unresized */ }

const log = (msg) => console.log(`[mls] ${msg}`);
const warn = (msg) => console.warn(`[mls] ${msg}`);
const tsPlus = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A message safe to store and show: our own error text, or just the error class. */
function safeMessage(err) {
  if (err instanceof MlsError) return err.message.slice(0, 500);
  return `${err && err.name ? err.name : 'Error'} (details in the server log)`;
}

function chooseMode(feed, settings, requested) {
  if (requested === 'full' || feed.full_sync_requested || !feed.last_full_sync_at) return 'full';
  if (requested === 'incremental') return 'incremental';
  const age = Date.now() - Date.parse(feed.last_full_sync_at + (feed.last_full_sync_at.endsWith('Z') ? '' : 'Z'));
  return age > settings.fullSyncDays * 86400000 ? 'full' : 'incremental';
}

/**
 * Runs one sync for one feed. Returns the mls_sync_runs row.
 * opts: { mode: 'full'|'incremental'|undefined, trigger, settings, feedConfig, httpOpts, publicBaseUrl }
 */
async function syncFeed(feed, opts) {
  const { settings, feedConfig, trigger = 'manual', httpOpts = {} } = opts;
  if (!S.acquireLock(feed.id)) return { skipped: true, reason: 'a sync for this feed is already running' };
  const board = S.boardOf(feed);
  const mode = chooseMode(feed, settings, opts.mode);
  const startedAt = S.nowTs();
  const cursorBefore = feed.cursor_ts ? `${feed.cursor_ts}|${feed.cursor_key || ''}` : null;
  const runId = Number(db.prepare('INSERT INTO mls_sync_runs (feed_id, mode, trigger, started_at, cursor_before) VALUES (?, ?, ?, ?, ?)')
    .run(feed.id, mode, trigger, startedAt, cursorBefore).lastInsertRowid);
  const counts = { fetched: 0, created: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, photos_cached: 0 };
  let pagesDone = 0;
  let cursor = { ts: feed.cursor_ts, key: feed.cursor_key };
  let openHousesSupported = board.fetchOpenHouses !== false;
  let error = null;

  db.prepare('UPDATE mls_feeds SET last_attempt_at = ? WHERE id = ?').run(startedAt, feed.id);
  try {
    if (!feedConfig) throw new MlsAuthError(`Feed "${feed.key}" is not configured on this server (MLS_* settings missing).`);
    const provider = createProvider(feedConfig, board, httpOpts);
    const since = mode === 'full' ? null : (feed.cursor_ts ? { ts: feed.cursor_ts, key: feed.cursor_key } : null);

    for await (const page of provider.properties({ since, pageSize: board.pageSize })) {
      counts.fetched += page.length;
      let pageSkipped = 0;
      const touched = [];
      const advance = (ts, key) => {
        if (ts && key && (!cursor.ts || ts > cursor.ts || (ts === cursor.ts && key > (cursor.key || '')))) cursor = { ts, key };
      };
      db.exec('BEGIN');
      try {
        for (const raw of page) {
          let mapped;
          try {
            if (raw && isDeleted(board, raw)) {
              const key = raw[board.keyField];
              if (key) {
                counts.removed += S.deleteByKey(feed.id, String(key));
                advance(isoTs(raw[board.timestampField]), String(key));
              }
              continue;
            }
            mapped = mapListing(board, raw);
          } catch (err) {
            if (!(err instanceof MlsSchemaError)) throw err;
            counts.skipped++; pageSkipped++;
            continue;
          }
          const result = S.upsertListing(feed, mapped, raw, board, runId);
          counts[result.action]++;
          if (result.action !== 'unchanged' || mode === 'full') touched.push({ id: result.id, raw, mapped, result });
          advance(mapped.modification_ts, mapped.listing_key);
        }
        // Inline media (RESO $expand) is part of the record.
        for (const t of touched) {
          const inline = t.raw[board.resources.media];
          if (Array.isArray(inline)) S.setMedia(t.id, mapMedia(board, inline));
        }
        db.prepare('UPDATE mls_feeds SET cursor_ts = ?, cursor_key = ? WHERE id = ?').run(cursor.ts, cursor.key, feed.id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      pagesDone++;
      if (pageSkipped >= 5 && pageSkipped > page.length / 2) {
        throw new MlsSchemaError(`${pageSkipped} of ${page.length} records in one page could not be read (missing ${board.keyField} or ${board.timestampField}); the feed's format may have changed. Check config/mls-boards/${board.key}.json.`);
      }

      // Media from a separate resource, and open houses.
      const changed = touched.filter((t) => t.result.action !== 'unchanged');
      if (!board.expandMedia) {
        for (const t of changed) if (t.result.action === 'created' || t.result.photosChanged) S.setMedia(t.id, mapMedia(board, await provider.media(t.mapped.listing_key)));
      }
      if (openHousesSupported && changed.length) {
        try {
          const items = (await provider.openHouses(changed.map((t) => t.mapped.listing_key))).map((o) => mapOpenHouse(board, o)).filter(Boolean);
          for (const t of changed) S.setOpenHouses(t.id, items.filter((o) => o.listing_key === t.mapped.listing_key));
        } catch (err) {
          if (!(err instanceof MlsSchemaError)) throw err;
          openHousesSupported = false;
          warn(`feed ${feed.key}: open houses unavailable (${safeMessage(err)}); continuing without them`);
        }
      }
    }

    // A complete full sync: anything not seen any more was removed from the feed.
    if (mode === 'full') {
      if (counts.skipped === 0) {
        const gone = db.prepare('SELECT id FROM mls_listings WHERE feed_id = ? AND (seen_run_id IS NULL OR seen_run_id <> ?)').all(feed.id, runId).map((r) => r.id);
        counts.removed += S.deleteListings(gone);
      } else {
        warn(`feed ${feed.key}: ${counts.skipped} unreadable records, so removed listings were not deleted in this full sync`);
      }
    }
    applyRetention(feed, board);
    counts.photos_cached = await cachePhotos(feed, board, settings.photoBatch, (u) => provider.fetchPhoto(u));
  } catch (err) {
    error = err;
  }

  const finishedAt = S.nowTs();
  const status = !error ? (mode === 'full' && counts.skipped ? 'partial' : 'ok') : (pagesDone ? 'partial' : 'failed');
  const cursorAfter = cursor.ts ? `${cursor.ts}|${cursor.key || ''}` : null;
  db.prepare(`UPDATE mls_sync_runs SET status = ?, finished_at = ?, fetched = ?, created = ?, updated = ?, unchanged = ?, removed = ?, skipped = ?,
      photos_cached = ?, error_class = ?, error_message = ?, cursor_after = ? WHERE id = ?`)
    .run(status, finishedAt, counts.fetched, counts.created, counts.updated, counts.unchanged, counts.removed, counts.skipped,
      counts.photos_cached, error ? (error.name || 'Error') : null, error ? safeMessage(error) : null, cursorAfter, runId);

  if (!error) {
    db.prepare(`UPDATE mls_feeds SET last_success_at = ?, consecutive_failures = 0, last_error = NULL, next_attempt_at = NULL
        ${mode === 'full' ? ', last_full_sync_at = ?, full_sync_requested = 0' : ''} WHERE id = ?`)
      .run(...(mode === 'full' ? [finishedAt, finishedAt, feed.id] : [finishedAt, feed.id]));
    log(`feed ${feed.key}: ${mode} sync ${status}: ${counts.fetched} fetched, ${counts.created} new, ${counts.updated} updated, ${counts.removed} removed, ${counts.skipped} skipped, ${counts.photos_cached} photos`);
  } else {
    const failures = feed.consecutive_failures + 1;
    // Credentials need a person: retry rarely. Everything else: exponential backoff, 5 min to 6 h.
    const delay = error instanceof MlsAuthError ? 6 * 3600000 : Math.min(6 * 3600000, 5 * 60000 * 2 ** (failures - 1));
    db.prepare('UPDATE mls_feeds SET consecutive_failures = ?, last_error = ?, next_attempt_at = ? WHERE id = ?')
      .run(failures, safeMessage(error), tsPlus(delay), feed.id);
    console.error(`[mls] feed ${feed.key}: ${mode} sync ${status} (${error.name || 'Error'}): ${safeMessage(error)}`);
    if (!(error instanceof MlsError)) console.error(error.stack); // our own bug: stack only, no feed data
    if (error instanceof MlsAuthError ? failures === 1 : failures === 3) alertAdmins(feed, error, failures, opts);
  }
  S.releaseLock(feed.id);

  if (!error || pagesDone) {
    try { alerts.processSavedSearches({ publicBaseUrl: opts.publicBaseUrl }); } catch (err) { console.error('[mls] saved-search alerts failed:', err.message); }
  }
  return db.prepare('SELECT * FROM mls_sync_runs WHERE id = ?').get(runId);
}

function alertAdmins(feed, error, failures, opts) {
  const recipients = mailer.adminRecipients(opts.adminEmails || []);
  const what = error instanceof MlsAuthError ? 'its credentials were rejected' : `${failures} syncs in a row failed`;
  for (const r of recipients) {
    mailer.queue({
      userId: r.userId, to: r.email, kind: 'mls_sync_alert',
      subject: `MLS feed "${feed.name}" needs attention`,
      body: `The MLS feed "${feed.name}" (${feed.key}) is not syncing: ${what}.\n\nLast error: ${safeMessage(error)}\n\nSync health: ${(opts.publicBaseUrl || '')}/app/mls`,
    });
  }
  warn(`feed ${feed.key}: alert queued for ${recipients.length} admin(s)`);
}

/** Board retention rules: inactive listings and old access-log rows. */
function applyRetention(feed, board) {
  const days = board.retention.inactiveDays;
  if (days > 0) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const ids = db.prepare("SELECT id FROM mls_listings WHERE feed_id = ? AND status IN ('sold','withdrawn','expired') AND modification_ts < ?").all(feed.id, cutoff).map((r) => r.id);
    if (ids.length) log(`feed ${feed.key}: retention removed ${S.deleteListings(ids)} inactive listings older than ${days} days`);
  }
  const logDays = board.retention.accessLogDays;
  if (logDays > 0) db.prepare("DELETE FROM mls_access_log WHERE at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)").run(`-${logDays} days`);
}

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

/** Downloads, resizes and stores photos the board allows us to cache. */
async function cachePhotos(feed, board, limit, fetchPhoto) {
  if (board.photos.cache === false || limit <= 0) return 0;
  fs.mkdirSync(S.MEDIA_DIR, { recursive: true });
  const rows = db.prepare(`SELECT m.* FROM mls_media m JOIN mls_listings l ON l.id = m.mls_listing_id
      WHERE l.feed_id = ? AND m.fetched_at IS NULL AND m.fetch_attempts < 3
      ORDER BY m.position = 0 DESC, l.first_seen_at DESC, m.position LIMIT ?`).all(feed.id, limit);
  let done = 0;
  for (const m of rows) {
    try {
      const res = await fetchPhoto(m.source_url);
      const type = String(res.headers.get('content-type') || '');
      if (!/^image\/(jpeg|png|webp|gif)/.test(type)) throw new MlsSchemaError(`photo is not an image (${type.slice(0, 40) || 'no type'})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_PHOTO_BYTES) throw new MlsSchemaError('photo is larger than 15 MB');
      const base = `f${feed.id}-${m.id}-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)}`;
      let file; let thumb;
      if (sharp) {
        file = `${base}.jpg`; thumb = `${base}-t.jpg`;
        await sharp(buf).rotate().resize({ width: board.photos.maxWidth, withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toFile(path.join(S.MEDIA_DIR, file));
        await sharp(buf).rotate().resize({ width: board.photos.thumbWidth, withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(path.join(S.MEDIA_DIR, thumb));
      } else {
        const ext = { 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[type.split(';')[0]] || '.jpg';
        file = thumb = base + ext;
        fs.writeFileSync(path.join(S.MEDIA_DIR, file), buf);
      }
      db.prepare('UPDATE mls_media SET file_name = ?, thumb_name = ?, fetched_at = ?, fetch_error = NULL WHERE id = ?').run(file, thumb, S.nowTs(), m.id);
      done++;
    } catch (err) {
      if (err instanceof MlsAuthError) throw err;
      db.prepare('UPDATE mls_media SET fetch_attempts = fetch_attempts + 1, fetch_error = ? WHERE id = ?').run(safeMessage(err).slice(0, 200), m.id);
    }
  }
  return done;
}

// ---------- scheduling ----------

/** Feeds whose next sync is due (interval elapsed and not backing off). */
function dueFeeds(settings, now = Date.now()) {
  const parse = (t) => (t ? Date.parse(t.endsWith('Z') ? t : `${t}Z`) : 0);
  return S.listFeeds().filter((f) => f.enabled
    && now >= parse(f.next_attempt_at)
    && (f.full_sync_requested || now - parse(f.last_attempt_at) >= settings.syncMinutes * 60000));
}

async function syncDue(settings, opts = {}) {
  const runs = [];
  for (const feed of dueFeeds(settings)) {
    const cfg = settings.feeds.find((c) => c.key === feed.key);
    runs.push(await syncFeed(feed, { ...opts, settings, feedConfig: cfg, trigger: opts.trigger || 'schedule' }));
  }
  return runs;
}

let timer = null;
let busy = false;
/** Starts the in-process scheduler (checks every minute). */
function startScheduler(settings, opts = {}) {
  if (timer || !settings.feeds.length || settings.syncMinutes === 0) return null;
  S.ensureFeeds(settings.feeds);
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await syncDue(settings, opts); } catch (err) { console.error('[mls] scheduler error:', err.message); } finally { busy = false; }
  };
  timer = setInterval(tick, 60000);
  timer.unref();
  setTimeout(tick, 5000).unref();
  log(`scheduler on: ${settings.feeds.length} feed(s), every ${settings.syncMinutes} min, full sync every ${settings.fullSyncDays} days`);
  return timer;
}

/** Runs a sync soon for one feed (webhooks and the dashboard button), without waiting for it. */
const pendingTriggers = new Map();
function triggerSoon(feed, settings, opts = {}, delayMs = 3000) {
  if (pendingTriggers.has(feed.id)) return false;
  const t = setTimeout(async () => {
    pendingTriggers.delete(feed.id);
    const cfg = settings.feeds.find((c) => c.key === feed.key);
    try { await syncFeed(S.getFeed(feed.id), { ...opts, settings, feedConfig: cfg }); } catch (err) { console.error('[mls] triggered sync error:', err.message); }
  }, delayMs);
  t.unref();
  pendingTriggers.set(feed.id, t);
  return true;
}

module.exports = { syncFeed, syncDue, dueFeeds, startScheduler, triggerSoon, cachePhotos, applyRetention, chooseMode, safeMessage };
