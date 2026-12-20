'use strict';

const crypto = require('node:crypto');
const Roi = require('./public/js/roi');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const store = require('./db');
const { createAuth, safeReturnTo } = require('./lib/auth');
const accounts = require('./lib/accounts');
const { createGoogleClient, randomToken } = require('./lib/google');
const manageRouter = require('./routes/manage');
const apiV1 = require('./routes/api-v1');
const workspace = require('./routes/workspace');
const R = require('./lib/resources');
const { runWithContext } = require('./lib/audit');
const { mlsSettings, loadBoard } = require('./lib/mls/config');
const mlsStore = require('./lib/mls/store');
const mlsSync = require('./lib/mls/sync');
const mlsRoutes = require('./routes/mls');
const publicOps = require('./routes/public-ops');
const accountRoutes = require('./routes/accounts');
const platform = require('./lib/platform');
const jobs = require('./lib/jobs');

// Satellite and street map tiles (public/js/map.js).
const MAP_TILE_HOSTS = 'https://server.arcgisonline.com https://tile.openstreetmap.org';

const csv = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function configFromEnv(env = process.env) {
  const publicBaseUrl = (env.PUBLIC_BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/+$/, '');
  return {
    siteName: env.SITE_NAME || 'Terrastone Realty',
    publicBaseUrl,
    cookieSecure: env.COOKIE_SECURE !== 'false',
    adminUser: env.ADMIN_USER || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    adminEmails: csv(env.ADMIN_EMAILS),
    requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION === 'true',
    defaultOwnerEmail: env.DEFAULT_OWNER_EMAIL || '',
    mls: mlsSettings(env),
    geocoderUrl: env.GEOCODER_URL || undefined,
    google: {
      clientId: env.GOOGLE_CLIENT_ID || '',
      clientSecret: env.GOOGLE_CLIENT_SECRET || '',
      redirectUri: `${publicBaseUrl}/auth/google/callback`,
    },
  };
}

/**
 * Builds the Express app. Tests pass their own config (e.g. a fake Google
 * client); production reads everything from environment variables.
 */
function createApp(config = configFromEnv(), { googleClient } = {}) {
  const google = googleClient || createGoogleClient(config.google);
  const auth = createAuth(config);
  store.claimDefaultOwner(config.defaultOwnerEmail);
  const mls = config.mls || mlsSettings({});
  try {
    mlsStore.ensureFeeds(mls.feeds);
  } catch (err) {
    console.error(`[mls] feed configuration error: ${err.message}`);
  }
  // Boards that forbid caching photos are shown from the MLS's own image host.
  const hotlinkPhotos = mls.feeds.some((f) => { try { return loadBoard(f.board).photos.cache === false; } catch { return false; } });

  const geocoder = { url: config.geocoderUrl, userAgent: `${config.siteName} listing map (${config.publicBaseUrl})` };

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  // gzip/brotli for pages, CSS, JS and JSON; images and media are already compressed.
  app.use(require('compression')({ threshold: 1024 }));

  // ---------- template helpers ----------
  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const num = new Intl.NumberFormat('en-US');
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const tsFmt = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  Object.assign(app.locals, {
    siteName: config.siteName,
    PROPERTY_TYPES: store.PROPERTY_TYPES,
    googleEnabled: google.enabled,
    passwordLoginEnabled: Boolean(config.adminPassword),
    requireEmailVerification: Boolean(config.requireEmailVerification),
    fmtPrice: (l) => money.format(l.price) + (l.deal_type === 'rent' ? '/mo' : ''),
    fmtNum: (n) => num.format(n || 0),
    cap: (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : ''),
    imageUrl: (l) => (l.images && l.images.length ? `/uploads/${l.images[0].filename}` : `/placeholder/${l.id}.svg`),
    year: new Date().getFullYear(),
    usd: (v) => usd.format(v),
    fmtTs: (t) => {
      const d = t ? new Date(/Z$|[+-]\d\d:\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`) : null;
      return d && !Number.isNaN(d.getTime()) ? `${tsFmt.format(d)} UTC` : '—';
    },
    STATUS_LABELS: mlsStore.STATUS_LABELS,
    mlsEnabled: mls.feeds.length > 0,
  });

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy':
        `default-src 'self'; img-src 'self' data: ${hotlinkPhotos ? 'https:' : MAP_TILE_HOSTS}; style-src 'self'; script-src 'self'; form-action 'self' https://accounts.google.com https://checkout.stripe.com https://*.plaid.com; frame-ancestors 'self'`,
    });
    if (config.cookieSecure && req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    res.locals.path = req.path;
    res.locals.query = req.query;
    next();
  });

  app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d' }));
  app.use('/vendor/leaflet', express.static(path.dirname(require.resolve('leaflet/dist/leaflet.js')), { maxAge: '7d', fallthrough: false }));
  app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: '7d', fallthrough: false }));
  app.use('/mls-media', express.static(mlsStore.MEDIA_DIR, { maxAge: '7d', fallthrough: false }));
  app.use(mlsRoutes.webhook({ mls, publicBaseUrl: config.publicBaseUrl }));
  app.use(publicOps.early({ siteName: config.siteName }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(auth.sameOrigin);
  app.use(auth.loadUser);
  // API clients may sign in with a personal API token instead of a session cookie.
  app.use('/api', platform.bearerAuth);
  // Who is acting, for the audit trail (read by database triggers).
  app.use((req, res, next) => {
    const ctx = { userId: req.user ? req.user.id : null, ip: req.ip, requestId: crypto.randomUUID() };
    res.set('X-Request-Id', ctx.requestId);
    runWithContext(ctx, next);
  });

  // Generated placeholder image for listings without photos.
  app.get('/placeholder/:id.svg', (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    const h = [210, 160, 25, 280, 340, 190][id % 6];
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500">
        <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="hsl(${h},55%,82%)"/><stop offset="1" stop-color="hsl(${h},45%,62%)"/>
        </linearGradient></defs>
        <rect width="800" height="500" fill="url(#g)"/>
        <rect y="400" width="800" height="100" fill="hsl(${h},30%,45%)" opacity=".35"/>
        <g fill="#fff" opacity=".92"><polygon points="400,120 590,260 210,260"/><rect x="250" y="255" width="300" height="150"/></g>
        <g fill="hsl(${h},35%,40%)"><rect x="370" y="320" width="60" height="85" rx="4"/>
          <rect x="280" y="290" width="60" height="50" rx="3"/><rect x="460" y="290" width="60" height="50" rx="3"/></g>
      </svg>`
    );
  });

  // ---------- public pages ----------
  // The homepage also holds the sign-in / create-account card for signed-out visitors.
  const renderHome = (req, res, authForm = {}, status = 200) => {
    res.status(status).render('home', {
      title: 'Find your next home',
      featured: store.featuredListings(6),
      cities: store.cities(),
      pains: require('./lib/solutions').PAINS,
      roi: Roi.calculate({}),
      stats: store.db.prepare(`SELECT
        (SELECT COUNT(*) FROM listings WHERE status = 'active') AS listings,
        (SELECT COUNT(DISTINCT city) FROM listings WHERE status = 'active') AS cities`).get(),
      authForm: { minLen: accounts.MIN_LEN, ...authForm },
    });
  };
  app.get('/', (req, res) => {
    const q = req.query;
    renderHome(req, res, {
      tab: q.auth === 'signup' ? 'signup' : 'login',
      next: safeReturnTo(q.next || '/app'),
      error: typeof q.error === 'string' ? q.error.slice(0, 200) : '',
      notice: q.verified === '1' ? 'Email confirmed. Sign in to continue.' : q.reset === '1' ? 'Password changed. Sign in with your new password.' : '',
    });
  });

  app.get('/listings', (req, res) => {
    const result = store.searchPublicListings(req.query, { page: parseInt(req.query.page, 10) || 1 });
    res.render('listings', { title: 'Browse properties', ...result, cities: store.cities() });
  });

  function renderListing(res, req, listing, extra = {}) {
    res.render('listing', {
      title: listing.title,
      listing,
      similar: store.similarListings(listing),
      saved: req.user ? store.isSaved(req.user.id, listing.id) : false,
      sent: false,
      errors: [],
      form: req.user ? { name: req.user.display_name, email: req.user.email } : {},
      ...extra,
    });
  }

  app.get('/listings/:id', (req, res, next) => {
    const listing = store.getPublicListing(parseInt(req.params.id, 10));
    if (!listing) return next();
    renderListing(res, req, listing, { sent: req.query.sent === '1' });
  });

  app.get('/roi', (req, res) => {
    res.render('roi', { title: 'ROI calculator', roi: Roi.calculate(req.query) });
  });

  app.get('/about', (req, res) => res.render('about', { title: 'About us' }));
  app.get('/solutions', (req, res) => res.render('solutions', { title: 'Landlord problems we solve', pains: require('./lib/solutions').PAINS }));
  app.get('/contact', (req, res) =>
    res.render('contact', {
      title: 'Contact us', sent: req.query.sent === '1', errors: [],
      form: req.user ? { name: req.user.display_name, email: req.user.email } : {},
    })
  );

  function validateInquiry(body) {
    const form = {
      name: String(body.name || '').trim().slice(0, 120),
      email: String(body.email || '').trim().slice(0, 200),
      phone: String(body.phone || '').trim().slice(0, 40),
      message: String(body.message || '').trim().slice(0, 5000),
    };
    const errors = [];
    if (!form.name) errors.push('Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) errors.push('Please enter a valid email address.');
    if (form.message.length < 5) errors.push('Please write a short message.');
    return { form, errors };
  }

  app.post('/inquiries', (req, res, next) => {
    const isBot = Boolean(req.body.website); // honeypot field
    const listingId = parseInt(req.body.listing_id, 10) || null;
    const listing = listingId ? store.getPublicListing(listingId) : null;
    if (listingId && !listing) return next();
    const { form, errors } = validateInquiry(req.body);
    if (errors.length) {
      res.status(400);
      if (listing) return renderListing(res, req, listing, { errors, form });
      return res.render('contact', { title: 'Contact us', sent: false, errors, form });
    }
    if (!isBot) store.createInquiry({ listing_id: listingId, sender_user_id: req.user && req.user.id, ...form });
    res.redirect(303, `${listing ? `/listings/${listing.id}` : '/contact'}?sent=1#inquiry`);
  });

  app.get('/healthz', (req, res) => res.type('text').send('ok'));
  // The commit this copy runs (written by the deploy; "dev" when run from a checkout).
  const appVersion = (() => { try { return require('fs').readFileSync(require('path').join(__dirname, 'VERSION'), 'utf8').trim(); } catch { return 'dev'; } })();
  app.get('/version', (req, res) => res.set('Cache-Control', 'no-store').type('text').send(appVersion));
  app.use(publicOps.routes({ publicBaseUrl: config.publicBaseUrl, siteName: config.siteName }));

  // ---------- sign in / sign out ----------
  app.use(accountRoutes({ auth, renderHome, publicBaseUrl: config.publicBaseUrl, siteName: config.siteName, adminEmails: config.adminEmails, requireEmailVerification: Boolean(config.requireEmailVerification) }));

  app.get('/auth/google', (req, res) => {
    if (!google.enabled) return res.redirect(303, '/login?error=Google+sign-in+is+not+configured');
    const tx = { state: randomToken(), nonce: randomToken(), codeVerifier: randomToken(48), returnTo: safeReturnTo(req.query.next) };
    store.createOAuthState(tx);
    auth.setOAuthCookie(res, tx.state); // binds the login to this browser
    res.redirect(303, google.authorizationUrl(tx));
  });

  app.get('/auth/google/callback', async (req, res) => {
    const fail = (msg) => res.redirect(303, `/login?error=${encodeURIComponent(msg)}`);
    const cookieState = auth.readOAuthCookie(req);
    auth.clearOAuthCookie(res);
    if (req.query.error) return fail('Google sign-in was cancelled.');
    if (!req.query.state || req.query.state !== cookieState) return fail('Sign-in expired. Please try again.');
    const tx = store.consumeOAuthState(String(req.query.state));
    if (!tx) return fail('Sign-in expired. Please try again.');
    try {
      const tokens = await google.exchangeCode(String(req.query.code || ''), tx.code_verifier);
      const identity = await google.verifyIdToken(tokens.id_token, tx.nonce);
      const user = store.upsertGoogleUser(identity, { adminEmails: config.adminEmails });
      R.linkPeopleByEmail(user.id, user.email); // owner / resident / vendor records with this verified email
      if (req.sessionToken) store.deleteSession(req.sessionToken); // no session fixation
      auth.setSessionCookie(res, store.createSession(user.id));
      res.redirect(303, safeReturnTo(tx.return_to));
    } catch (err) {
      console.error('Google sign-in failed:', err.message);
      fail(err.message.includes('different Google account') ? err.message : 'Google sign-in failed. Please try again.');
    }
  });

  // Break-glass owner login with the existing ADMIN_PASSWORD (HTTP Basic).
  app.get('/login/password', (req, res) => {
    if (!auth.basicAuthOk(req)) {
      return res.set('WWW-Authenticate', 'Basic realm="Site owner", charset="UTF-8"').status(401).send('Authentication required');
    }
    if (req.sessionToken) store.deleteSession(req.sessionToken);
    auth.setSessionCookie(res, store.createSession(store.defaultOwnerId()));
    res.redirect(303, safeReturnTo(req.query.next || '/admin'));
  });

  app.post('/logout', (req, res) => {
    store.deleteSession(req.sessionToken);
    auth.clearSessionCookie(res);
    res.redirect(303, '/');
  });

  // ---------- signed-in users: private data ----------
  app.use('/dashboard', auth.requireUser, manageRouter({ basePath: '/dashboard', area: 'dashboard', scopeOf: (req) => req.user.id, geocoder }));

  app.get('/saved', auth.requireUser, (req, res) => {
    res.render('saved', {
      title: 'Saved',
      listings: store.listSavedListings(req.user.id),
      searches: store.listSavedSearches(req.user.id),
    });
  });

  app.post('/saved/listings/:id', auth.requireUser, (req, res, next) => {
    const id = parseInt(req.params.id, 10);
    if (req.body.action === 'remove') store.unsaveListing(req.user.id, id);
    else if (!store.saveListing(req.user.id, id)) return next();
    res.redirect(303, safeReturnTo(req.body.back || `/listings/${id}`));
  });

  app.post('/saved/searches', auth.requireUser, (req, res) => {
    const query = String(req.body.query || '').replace(/^\?/, '').slice(0, 1000);
    const name = String(req.body.name || '').trim().slice(0, 100) || 'My search';
    store.createSavedSearch(req.user.id, name, query);
    res.redirect(303, '/saved');
  });

  app.post('/saved/searches/:id/delete', auth.requireUser, (req, res, next) => {
    if (!store.deleteSavedSearch(parseInt(req.params.id, 10), req.user.id)) return next();
    res.redirect(303, '/saved');
  });

  app.get('/settings', auth.requireUser, (req, res) => {
    res.render('settings', { title: 'Settings', settings: store.getSettings(req.user.id), saved: req.query.saved === '1', passwordSaved: req.query.password === '1', passwordErrors: [], minLen: 10 });
  });

  app.post('/settings', auth.requireUser, (req, res) => {
    store.updateSettings(req.user.id, {
      theme: req.body.theme,
      display_name: String(req.body.display_name || '').trim().slice(0, 100),
    });
    res.redirect(303, '/settings?saved=1');
  });

  // ---------- JSON API (always scoped to the signed-in user) ----------
  // Property-management platform: REST API and workspace.
  app.use('/api/v1', apiV1({ requireUser: auth.requireUser, mls }));
  app.use('/app', workspace({ requireUser: auth.requireUser, mls, publicBaseUrl: config.publicBaseUrl, adminEmails: config.adminEmails, siteName: config.siteName }));
  app.use(mlsRoutes({ requireUser: auth.requireUser, mls, publicBaseUrl: config.publicBaseUrl }));

  const api = express.Router();
  api.use(auth.requireUser);
  api.get('/me', (req, res) => {
    const { id, email, display_name, role, created_at } = req.user;
    res.json({ id, email, display_name, role, created_at, settings: store.getSettings(id) });
  });
  api.get('/saved', (req, res) => {
    res.json({
      listings: store.listSavedListings(req.user.id).map(({ id, title, price, city, deal_type }) => ({ id, title, price, city, deal_type })),
      searches: store.listSavedSearches(req.user.id),
    });
  });
  api.get('/my/listings', (req, res) => {
    res.json(store.searchOwnedListings(req.user.id, req.query, { page: parseInt(req.query.page, 10) || 1 }).listings);
  });
  api.get('/my/inquiries', (req, res) => res.json(store.listInquiries(req.user.id)));
  app.use('/api', api);

  // ---------- admin: everyone's data, admins only ----------
  app.use('/admin', auth.requireAdmin);
  app.get('/admin/users', (req, res) => res.render('admin/users', { title: 'Users', users: store.listUsers(), roles: R.ROLES, basePath: '/admin', area: 'admin' }));
  app.post('/admin/users/:id/roles', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (store.getUser(id) && R.ROLES.includes(req.body.role)) {
      if (req.body.action === 'revoke') R.revokeRole(id, req.body.role);
      else R.grantRole(id, req.body.role);
    }
    res.redirect(303, '/admin/users');
  });
  app.post('/admin/users/:id/role', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (id !== req.user.id) store.setUserRole(id, req.body.role === 'admin' ? 'admin' : 'user');
    res.redirect(303, '/admin/users');
  });
  app.use('/admin', manageRouter({ basePath: '/admin', area: 'admin', scopeOf: () => store.ALL_USERS, geocoder }));

  // ---------- errors ----------
  app.use((req, res) => {
    if (req.originalUrl.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    res.status(404).render('error', { title: 'Page not found', message: "We couldn't find that page." });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) return res.status(400).render('error', { title: 'Upload problem', message: err.message });
    if (err.status === 404 || err.statusCode === 404) {
      return res.status(404).render('error', { title: 'Page not found', message: "We couldn't find that page." });
    }
    console.error(err);
    res.status(500).render('error', { title: 'Something went wrong', message: 'Please try again in a moment.' });
  });

  setInterval(() => store.purgeExpired(), 6 * 3600 * 1000).unref();
  return app;
}

if (require.main === module) {
  const config = configFromEnv();
  const port = parseInt(process.env.PORT, 10) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp(config);
  mlsSync.startScheduler(config.mls, { publicBaseUrl: config.publicBaseUrl, adminEmails: config.adminEmails });
  jobs.start();
  app.listen(port, host, () => {
    console.log(`${config.siteName} listening on http://${host}:${port}`);
    console.log(app.locals.googleEnabled
      ? `Google sign-in enabled; redirect URI: ${config.google.redirectUri}`
      : 'Google sign-in disabled (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)');
  });
}

module.exports = { createApp, configFromEnv };
