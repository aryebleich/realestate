'use strict';
// Internal MLS pages in the workspace (/app/mls). Staff only: admins and
// property managers; owners may open market analytics.
//
//   GET  /app/mls                      sync health dashboard
//   POST /app/mls/feeds/:id/sync       sync now (admin)   ?mode=full for a full resync
//   POST /app/mls/feeds/:id/purge      delete all data of a feed (admin)
//   GET  /app/mls/listings             every status, with filters
//   GET  /app/mls/listings/:id         listing with status/price history
//   POST /app/mls/listings/:id/link    link to a managed property / unit
//   GET  /app/mls/market               market analytics and comps

const express = require('express');
const { db } = require('../db');
const R = require('../lib/resources');
const S = require('../lib/mls/store');
const sync = require('../lib/mls/sync');
const analytics = require('../lib/mls/analytics');
const mailer = require('../lib/mailer');

const isStaff = (ax) => Boolean(ax && (ax.isAdmin || ax.roles.has('property_manager')));
const canAnalyze = (ax) => isStaff(ax) || Boolean(ax && ax.roles.has('owner'));

module.exports = function mlsWorkspace({ mls, publicBaseUrl, adminEmails }) {
  const r = express.Router();
  const id = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : null);
  const staffOnly = (req, res, next) => (isStaff(req.ax) ? next() : res.status(403).render('error', { title: 'Staff only', message: 'MLS tools are for admins and property managers.' }));
  const adminOnly = (req, res, next) => (req.ax.isAdmin ? next() : res.status(403).render('error', { title: 'Admins only', message: 'Only admins can run or purge MLS feeds.' }));

  r.get('/', staffOnly, (req, res) => {
    const feeds = S.listFeeds().map((f) => ({
      ...f,
      configured: mls.feeds.some((c) => c.key === f.key),
      counts: db.prepare('SELECT status, COUNT(*) AS n FROM mls_listings WHERE feed_id = ? GROUP BY status').all(f.id),
      total: db.prepare('SELECT COUNT(*) AS n FROM mls_listings WHERE feed_id = ?').get(f.id).n,
      photos: db.prepare(`SELECT
          SUM(m.fetched_at IS NOT NULL) AS cached,
          SUM(m.fetched_at IS NULL AND m.fetch_attempts < 3) AS waiting,
          SUM(m.fetched_at IS NULL AND m.fetch_attempts >= 3) AS failed
        FROM mls_media m JOIN mls_listings l ON l.id = m.mls_listing_id WHERE l.feed_id = ?`).get(f.id),
      runs: db.prepare('SELECT * FROM mls_sync_runs WHERE feed_id = ? ORDER BY id DESC LIMIT 15').all(f.id),
      health: health(f, mls),
    }));
    const unconfigured = mls.feeds.length === 0;
    res.render('app/mls', {
      title: 'MLS connection', feeds, unconfigured, settings: mls,
      outboxPending: mailer.pending(),
      accessToday: db.prepare("SELECT COUNT(*) AS n FROM mls_access_log WHERE at >= strftime('%Y-%m-%dT00:00:00Z','now')").get().n,
      notice: req.query.notice || '',
    });
  });

  r.post('/feeds/:id/sync', staffOnly, adminOnly, (req, res, next) => {
    const feed = S.getFeed(id(req.params.id));
    if (!feed) return next();
    if (req.body.mode === 'full') db.prepare('UPDATE mls_feeds SET full_sync_requested = 1 WHERE id = ?').run(feed.id);
    db.prepare('UPDATE mls_feeds SET next_attempt_at = NULL WHERE id = ?').run(feed.id);
    const queued = sync.triggerSoon(feed, mls, { trigger: 'manual', publicBaseUrl, adminEmails }, 200);
    res.redirect(303, `/app/mls?notice=${queued ? 'sync-started' : 'sync-already-queued'}`);
  });

  r.post('/feeds/:id/purge', staffOnly, adminOnly, (req, res, next) => {
    const feed = S.getFeed(id(req.params.id));
    if (!feed) return next();
    if (String(req.body.confirm || '') !== feed.key) return res.redirect(303, '/app/mls?notice=purge-not-confirmed');
    const n = S.purgeFeed(feed.id);
    console.log(`[mls] feed ${feed.key}: purged ${n} listings by admin user ${req.user.id}`);
    res.redirect(303, '/app/mls?notice=purged');
  });

  r.get('/listings', staffOnly, (req, res) => {
    const result = S.search({ staff: true }, req.query, { page: parseInt(req.query.page, 10) || 1, perPage: 50 });
    S.logAccess({ userId: req.user.id, ip: req.ip, channel: 'workspace', action: 'search', count: result.total });
    res.render('app/mls-listings', {
      title: 'MLS listings', ...result,
      rows: result.data.map((row) => S.present({ staff: true }, row)),
      statusOptions: S.STATUSES, cities: S.cities({ staff: true }),
      queryString: new URLSearchParams(Object.entries(result.criteria).filter(([, v]) => v !== '' && v !== null).map(([k, v]) => [k, String(v)])).toString(),
    });
  });

  r.get('/listings/:id', staffOnly, (req, res, next) => {
    const row = S.get({ staff: true }, req.params.id);
    if (!row) return next();
    S.logAccess({ userId: req.user.id, ip: req.ip, channel: 'workspace', action: 'view', listingId: row.id });
    renderListing(req, res, row, {});
  });

  function renderListing(req, res, row, { error = '', status = 200 }) {
    const properties = R.list(req.ax, 'properties', { per_page: 100 }).data.filter((p) => req.ax.isAdmin || R.manages(req.ax, p.id));
    const units = row.linked_property_id ? R.list(req.ax, 'units', { property_id: row.linked_property_id, per_page: 100 }).data : [];
    res.status(status).render('app/mls-listing', {
      title: S.headline(row), l: S.present({ staff: true }, row), properties, units, error,
      linkedProperty: row.linked_property_id ? R.get(req.ax, 'properties', row.linked_property_id) : null,
      linkedUnit: row.linked_unit_id ? R.get(req.ax, 'units', row.linked_unit_id) : null,
    });
  }

  // Linking never changes the MLS data or our records: it only records that
  // this MLS listing is about one of our properties (or units).
  r.post('/listings/:id/link', staffOnly, (req, res, next) => {
    const row = S.get({ staff: true }, req.params.id);
    if (!row) return next();
    const pid = id(String(req.body.property_id || ''));
    const uid = id(String(req.body.unit_id || ''));
    const fail = (msg) => renderListing(req, res, row, { error: msg, status: 400 });
    if (row.linked_property_id && !req.ax.isAdmin && !R.manages(req.ax, row.linked_property_id)) return fail('This listing is linked to a property you do not manage.');
    if (!pid) {
      db.prepare('UPDATE mls_listings SET linked_property_id = NULL, linked_unit_id = NULL WHERE id = ?').run(row.id);
      return res.redirect(303, `/app/mls/listings/${row.id}`);
    }
    if (!R.get(req.ax, 'properties', pid) || !(req.ax.isAdmin || R.manages(req.ax, pid))) return fail('You can only link listings to properties you manage.');
    if (uid) {
      const unit = R.get(req.ax, 'units', uid);
      if (!unit || unit.property_id !== pid) return fail('That unit is not part of the chosen property.');
    }
    db.prepare('UPDATE mls_listings SET linked_property_id = ?, linked_unit_id = ? WHERE id = ?').run(pid, uid || null, row.id);
    console.log(`[mls] listing ${row.id} linked to property ${pid}${uid ? ` unit ${uid}` : ''} by user ${req.user.id}`);
    res.redirect(303, `/app/mls/listings/${row.id}`);
  });

  r.get('/market', (req, res) => {
    if (!canAnalyze(req.ax)) return res.status(403).render('error', { title: 'Not available', message: 'Market analytics are for staff and owners.' });
    const q = {
      city: String(req.query.city || '').slice(0, 100), postal_code: String(req.query.postal_code || '').slice(0, 20),
      property_type: String(req.query.property_type || 'residential').slice(0, 60), months: req.query.months || 6,
    };
    const m = analytics.market(q);
    const subject = { city: q.city, postal_code: q.postal_code, property_type: q.property_type, beds: req.query.beds, sqft: req.query.sqft };
    const showComps = Boolean(req.query.beds || req.query.sqft);
    const sale = showComps ? analytics.comps({ ...subject, mode: 'sale' }) : null;
    const rent = showComps ? analytics.comps({ ...subject, mode: 'rent' }) : null;
    S.logAccess({ userId: req.user.id, ip: req.ip, channel: 'workspace', action: showComps ? 'comps' : 'market', count: m.sold_count + m.active_count });
    res.render('app/mls-market', { title: 'Local market trends', q, m, sale, rent, query: req.query, cities: S.cities({ staff: true }) });
  });

  return r;
};

/** ok | stale | failing | off, for the dashboard. */
function health(feed, mls) {
  if (!feed.enabled) return { level: 'off', text: 'Not configured on this server' };
  if (feed.consecutive_failures > 0) return { level: 'failing', text: `${feed.consecutive_failures} failed sync${feed.consecutive_failures === 1 ? '' : 's'} in a row` };
  if (!feed.last_success_at) return { level: 'stale', text: 'Never synced' };
  const ageMin = (Date.now() - Date.parse(feed.last_success_at)) / 60000;
  const limit = Math.max(60, (mls.syncMinutes || 30) * 3);
  if (mls.syncMinutes > 0 && ageMin > limit) return { level: 'stale', text: `No successful sync for ${Math.round(ageMin / 60)} h` };
  return { level: 'ok', text: 'Healthy' };
}

module.exports.isStaff = isStaff;
module.exports.canAnalyze = canAnalyze;
module.exports.health = health;
