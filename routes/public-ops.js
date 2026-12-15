'use strict';
// Public endpoints of the operations platform:
//   GET|POST /apply/:propertyId          rental application form
//   GET      /apply/status/:token        applicant's private status page
//   GET|POST /sign/:token                electronic signature of a lease
//   POST     /chat/start, /chat/:token   listing-page lead chat (JSON)
//   GET      /feeds/ils/:token.xml       syndication feed for listing partners
//   GET      /feeds/calendar/:token.ics  a person's private calendar subscription (lib/calendar-feed)
//   POST     /webhooks/stripe            payment provider events (signed)
//   POST     /webhooks/twilio            incoming texts: STOP / START / HELP (signed)
//   POST     /mcp                        MCP server (Bearer API token)
// (The installable-app manifest is public/manifest.webmanifest.)

const express = require('express');
const store = require('../db');
const leasing = require('../lib/leasing');
const marketing = require('../lib/marketing');
const platform = require('../lib/platform');
const R = require('../lib/resources');

const { db } = store;
const id = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

/** Fixed-window rate limit per IP and key (in memory; one app process). */
function limiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (key) => {
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    return n <= max;
  };
}

/** Raw-body routes that must run before the body parsers (signature checks). */
function early({ siteName }) {
  const r = express.Router();
  r.post('/webhooks/stripe', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return res.status(404).json({ error: 'Not found' });
    const raw = req.body.toString('utf8');
    if (!platform.verifyStripe(raw, req.get('stripe-signature'), secret)) return res.status(400).json({ error: 'bad signature' });
    try {
      const event = JSON.parse(raw);
      const out = (await require('../lib/autopay').handleEvent(event)) || platform.stripeEvent(event);
      res.json({ received: true, ...out });
    } catch (err) {
      console.error(`[payments] webhook error: ${err.message}`);
      res.status(500).json({ error: 'failed' });
    }
  });

  // Incoming texts (Twilio). Signed with the auth token; only the keyword is kept.
  r.post('/webhooks/twilio', express.urlencoded({ extended: false, limit: '64kb' }), (req, res) => {
    const sms = require('../lib/sms');
    const token = process.env.TWILIO_AUTH_TOKEN;
    if (!token) return res.status(404).json({ error: 'Not found' });
    const url = process.env.TWILIO_WEBHOOK_URL || `${(process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '')}/webhooks/twilio`;
    const params = req.body && typeof req.body === 'object' ? req.body : {};
    if (!sms.verifySignature(url, params, req.get('x-twilio-signature'), token)) return res.status(403).type('text/plain').send('bad signature');
    res.type('text/xml').send(sms.twiml(sms.inbound(params)));
  });

  // MCP over HTTP (JSON-RPC 2.0). Stateless: each request carries its Bearer token.
  r.post('/mcp', platform.bearerAuth, express.json({ limit: '256kb' }), async (req, res) => {
    if (!req.user) return res.status(401).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Send an API token: Authorization: Bearer rt_…' } });
    const ctx = { ax: R.accessFor(req.user), scope: req.tokenScope };
    const msgs = Array.isArray(req.body) ? req.body : [req.body];
    const out = [];
    for (const m of msgs.slice(0, 20)) {
      const reply = await platform.mcpHandle(m, ctx, { siteName });
      if (reply) out.push(reply);
    }
    if (!out.length) return res.status(202).end();
    res.json(Array.isArray(req.body) ? out : out[0]);
  });
  r.get('/mcp', (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Use POST with JSON-RPC messages.' }));
  return r;
}

function routes({ publicBaseUrl, siteName }) {
  const r = express.Router();
  const applyLimit = limiter({ windowMs: 3600_000, max: 10 });
  const chatLimit = limiter({ windowMs: 600_000, max: 60 });

  // ----- applications -----
  const propertyFor = (pid) => db.prepare('SELECT id, name, address_line1, city, state FROM properties WHERE id = ?').get(pid);
  r.get('/apply/:pid', (req, res, next) => {
    const p = propertyFor(id(req.params.pid));
    if (!p) return next();
    res.render('public/apply', { title: `Apply · ${p.name}`, p, units: leasing.openUnits(p.id), policy: leasing.policy(p.id), form: { unit_id: req.query.unit || '' }, errors: [] });
  });
  r.post('/apply/:pid', (req, res, next) => {
    const p = propertyFor(id(req.params.pid));
    if (!p) return next();
    if (req.body.website) return res.redirect(303, '/'); // honeypot
    if (!applyLimit(`${req.ip}`)) return res.status(429).render('error', { title: 'Too many applications', message: 'Please try again in an hour.' });
    try {
      const { token } = leasing.submitApplication(p.id, req.body, { ip: req.ip });
      res.redirect(303, `/apply/status/${token}?new=1`);
    } catch (err) {
      if (err.status !== 400) return next(err);
      res.status(400).render('public/apply', { title: `Apply · ${p.name}`, p, units: leasing.openUnits(p.id), policy: leasing.policy(p.id), form: req.body, errors: err.errors });
    }
  });
  r.get('/apply/status/:token', (req, res, next) => {
    const a = leasing.byToken(req.params.token);
    if (!a) return next();
    res.set('Referrer-Policy', 'no-referrer').render('public/apply-status', { title: 'Your application', a, p: propertyFor(a.property_id), isNew: req.query.new === '1' });
  });

  // ----- e-signature -----
  const renderSign = (req, res, found, extra = {}) => {
    const others = db.prepare('SELECT name, role, signed_at FROM signature_signers WHERE request_id = ? ORDER BY id').all(found.request.id);
    res.set('Referrer-Policy', 'no-referrer').render('public/sign', { title: found.request.title, found, others, errors: [], done: false, ...extra });
  };
  r.get('/sign/:token', (req, res, next) => {
    const found = leasing.signerByToken(req.params.token);
    if (!found) return next();
    leasing.markViewed(found.signer.id);
    renderSign(req, res, found);
  });
  r.post('/sign/:token', (req, res, next) => {
    const found = leasing.signerByToken(req.params.token);
    if (!found) return next();
    try {
      const out = leasing.sign(req.params.token, req.body, { ip: req.ip, userAgent: req.get('user-agent') });
      renderSign(req, res, leasing.signerByToken(req.params.token), { done: true, completed: out.completed });
    } catch (err) {
      if (err.status !== 400) return next(err);
      res.status(400);
      renderSign(req, res, found, { errors: err.errors });
    }
  });

  // ----- lead chat (JSON) -----
  r.post('/chat/start', express.json({ limit: '4kb' }), (req, res) => {
    if (!chatLimit(`start:${req.ip}`)) return res.status(429).json({ error: 'Too many chats. Try again later.' });
    const listing = id(req.body?.listing_id) ? db.prepare("SELECT id FROM listings WHERE id = ? AND status = 'active'").get(id(req.body.listing_id)) : null;
    res.json({ token: marketing.startChat(listing?.id), greeting: 'Hi! Ask me anything about this home, or leave your details and our leasing team will follow up.' });
  });
  r.post('/chat/:token', express.json({ limit: '8kb' }), async (req, res, next) => {
    if (!chatLimit(`msg:${req.ip}`)) return res.status(429).json({ error: 'Too many messages. Try again later.' });
    try {
      const out = await marketing.chatReply(req.params.token, req.body?.message);
      if (!out) return res.status(404).json({ error: 'Chat expired. Reload the page.' });
      res.json({ reply: out.reply, ended: Boolean(out.ended) });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      next(err);
    }
  });

  // ----- ILS syndication -----
  r.get('/feeds/ils/:token.xml', (req, res, next) => {
    const feed = marketing.feedByToken(req.params.token);
    if (!feed) return next();
    res.type('application/xml').set('Cache-Control', 'private, max-age=900').send(marketing.ilsXml(feed, publicBaseUrl));
  });

  const calLimit = limiter({ windowMs: 60_000, max: 30 });
  r.get('/feeds/calendar/:token.ics', (req, res, next) => {
    if (!calLimit(req.ip)) return res.status(429).set('Retry-After', '60').type('text/plain').send('Too many requests');
    const CF = require('../lib/calendar-feed');
    const found = CF.userFor(req.params.token);
    if (!found) return next();
    res.type('text/calendar; charset=utf-8').set({ 'Cache-Control': 'private, max-age=900', 'Content-Disposition': 'inline; filename="calendar.ics"', 'X-Robots-Tag': 'noindex' })
      .send(CF.ics(found.ax, { publicBaseUrl, siteName }));
  });

  return r;
}

module.exports = { early, routes, limiter };
