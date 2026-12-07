'use strict';
// Public MLS pages (IDX display) and the provider webhook.
//
//   GET  /mls                    search MLS listings
//   GET  /mls/:id                one listing
//   GET  /mls/saved              the user's saved MLS searches (signed in)
//   POST /mls/saved              save the current search
//   POST /mls/saved/:id          change its alerts;  POST /mls/saved/:id/delete
//   GET  /mls/saved/:id/open     open it (clears its new-match count)
//   POST /webhooks/mls/:feedKey  provider change notification -> sync soon
//
// Every search and view is written to mls_access_log.

const crypto = require('node:crypto');
const express = require('express');
const S = require('../lib/mls/store');
const alerts = require('../lib/mls/alerts');
const sync = require('../lib/mls/sync');

module.exports = function mlsRoutes({ requireUser, mls, publicBaseUrl }) {
  const r = express.Router();
  const viewerOf = (req) => ({ signedIn: Boolean(req.user) });

  r.use('/mls', (req, res, next) => {
    res.locals.mlsNotices = S.feedNotices();
    next();
  });

  r.get('/mls', (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const result = S.search(viewerOf(req), req.query, { page });
    S.logAccess({ userId: req.user?.id, ip: req.ip, channel: 'web', action: 'search', count: result.total });
    const cities = S.cities(viewerOf(req));
    res.render('mls/index', {
      title: 'MLS listings',
      ...result,
      listings: result.data.map((row) => S.presentRow(viewerOf(req), row)),
      cities,
      statusOptions: S.statusOptions(viewerOf(req)),
      queryString: alerts.queryString(result.criteria),
    });
  });

  r.get('/mls/saved', requireUser, (req, res) => {
    res.render('mls/saved', { title: 'Saved MLS searches', searches: alerts.list(req.user.id), describe: alerts.describe, queryString: alerts.queryString, ALERTS: alerts.ALERTS });
  });

  r.post('/mls/saved', requireUser, (req, res, next) => {
    try {
      const criteria = Object.fromEntries(new URLSearchParams(String(req.body.query || '')));
      alerts.create(req.user.id, { name: req.body.name, criteria, alert: req.body.alert });
      res.redirect(303, '/mls/saved');
    } catch (err) {
      if (err.status === 400) return res.status(400).render('error', { title: 'Could not save', message: err.message });
      next(err);
    }
  });

  const id = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : null);
  r.post('/mls/saved/:id', requireUser, (req, res) => {
    alerts.update(req.user.id, id(req.params.id), { alert: req.body.alert });
    res.redirect(303, '/mls/saved');
  });
  r.post('/mls/saved/:id/delete', requireUser, (req, res) => {
    alerts.remove(req.user.id, id(req.params.id));
    res.redirect(303, '/mls/saved');
  });
  r.get('/mls/saved/:id/open', requireUser, (req, res, next) => {
    const s = alerts.list(req.user.id).find((x) => x.id === id(req.params.id));
    if (!s) return next();
    alerts.markSeen(req.user.id, s.id);
    res.redirect(303, `/mls?${alerts.queryString(s.criteria)}`);
  });

  r.get('/mls/:id', (req, res, next) => {
    const row = S.get(viewerOf(req), req.params.id);
    if (!row) return next();
    S.logAccess({ userId: req.user?.id, ip: req.ip, channel: 'web', action: 'view', listingId: row.id });
    res.render('mls/show', { title: S.headline(row), l: S.present(viewerOf(req), row) });
  });

  return r;
};

/**
 * Webhook router. Mounted before the form-body parser so the signature is
 * checked against the exact bytes received. The body must be signed with
 * MLS_WEBHOOK_SECRET: header X-MLS-Signature: sha256=<hex HMAC-SHA256 of the body>.
 */
module.exports.webhook = function mlsWebhook({ mls, publicBaseUrl }) {
  const r = express.Router();
  r.post('/webhooks/mls/:feedKey', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    const secret = mls.webhookSecret;
    const feed = secret && S.getFeedByKey(String(req.params.feedKey));
    if (!feed || !feed.enabled) return res.status(404).json({ error: 'Not found' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    const given = String(req.get('x-mls-signature') || '');
    const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      console.warn(`[mls] webhook for feed ${feed.key} rejected: bad signature`);
      return res.status(401).json({ error: 'Bad signature' });
    }
    const queued = sync.triggerSoon(feed, mls, { trigger: 'webhook', publicBaseUrl });
    res.status(202).json({ accepted: true, queued });
  });

  return r;
};
