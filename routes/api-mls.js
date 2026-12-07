'use strict';
// MLS endpoints of the REST API (mounted at /api/v1/mls). Same visibility
// rules as the pages: staff see every status; everyone else sees what the
// board allows signed-in consumers to see. Every call is logged.
//
//   GET    /api/v1/mls/listings              search (q, city, postal_code, property_type, status,
//                                            min_price, max_price, beds, baths, sort, page, per_page)
//   GET    /api/v1/mls/listings/:id          one listing (staff also get status/price history)
//   GET    /api/v1/mls/market                market figures (staff and owners)
//   GET    /api/v1/mls/comps                 comparable sales/rents (staff and owners)
//   GET    /api/v1/mls/feeds                 sync health (staff)
//   GET|POST /api/v1/mls/saved-searches,     PATCH|DELETE /api/v1/mls/saved-searches/:id

const express = require('express');
const S = require('../lib/mls/store');
const analytics = require('../lib/mls/analytics');
const alerts = require('../lib/mls/alerts');
const { isStaff, canAnalyze, health } = require('./mls-workspace');

module.exports = function apiMls({ mls }) {
  const r = express.Router();
  const viewer = (req) => (isStaff(req.ax) ? { staff: true } : { signedIn: true });
  const log = (req, action, extra = {}) => S.logAccess({ userId: req.user.id, ip: req.ip, channel: 'api', action, ...extra });

  r.get('/listings', (req, res) => {
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 25));
    const result = S.search(viewer(req), req.query, { page: parseInt(req.query.page, 10) || 1, perPage });
    log(req, 'search', { count: result.total });
    res.json({ ...result, data: result.data.map((row) => S.present(viewer(req), row)) });
  });

  r.get('/listings/:id', (req, res) => {
    const row = S.get(viewer(req), req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    log(req, 'view', { listingId: row.id });
    res.json({ data: S.present(viewer(req), row) });
  });

  r.get('/market', (req, res) => {
    if (!canAnalyze(req.ax)) return res.status(403).json({ error: 'Market analytics are for staff and owners' });
    const data = analytics.market(req.query);
    log(req, 'market', { count: data.sold_count + data.active_count });
    res.json({ data });
  });

  r.get('/comps', (req, res) => {
    if (!canAnalyze(req.ax)) return res.status(403).json({ error: 'Comps are for staff and owners' });
    const data = analytics.comps(req.query);
    log(req, 'comps', { count: data.count });
    res.json({ data });
  });

  r.get('/feeds', (req, res) => {
    if (!isStaff(req.ax)) return res.status(403).json({ error: 'Staff only' });
    res.json({
      data: S.listFeeds().map((f) => ({
        key: f.key, name: f.name, provider: f.provider, board: f.board, enabled: Boolean(f.enabled),
        health: health(f, mls), last_success_at: f.last_success_at, last_full_sync_at: f.last_full_sync_at,
        consecutive_failures: f.consecutive_failures, last_error: f.last_error, next_attempt_at: f.next_attempt_at,
      })),
    });
  });

  r.get('/saved-searches', (req, res) => res.json({ data: alerts.list(req.user.id).map(({ criteria_json: cj, ...s }) => s) }));
  r.post('/saved-searches', (req, res) => {
    const body = req.body || {};
    try {
      const sid = alerts.create(req.user.id, { name: body.name, criteria: body.criteria || {}, alert: body.alert });
      const s = alerts.list(req.user.id).find((x) => x.id === sid);
      delete s.criteria_json;
      res.status(201).json({ data: s });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
  });
  const sid = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : null);
  r.patch('/saved-searches/:id', (req, res) => {
    if (!alerts.ALERTS.includes((req.body || {}).alert)) return res.status(400).json({ error: `alert must be one of ${alerts.ALERTS.join(', ')}` });
    return alerts.update(req.user.id, sid(req.params.id), req.body) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
  });
  r.delete('/saved-searches/:id', (req, res) => (alerts.remove(req.user.id, sid(req.params.id)) ? res.status(204).end() : res.status(404).json({ error: 'Not found' })));

  return r;
};
