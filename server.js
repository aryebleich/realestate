'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const store = require('./db');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const SITE_NAME = process.env.SITE_NAME || 'Keystone Realty';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

// ---------- helpers available in every template ----------
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const num = new Intl.NumberFormat('en-US');
app.locals.siteName = SITE_NAME;
app.locals.PROPERTY_TYPES = store.PROPERTY_TYPES;
app.locals.fmtPrice = (l) => money.format(l.price) + (l.deal_type === 'rent' ? '/mo' : '');
app.locals.fmtNum = (n) => num.format(n || 0);
app.locals.cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
app.locals.imageUrl = (l) => (l.images && l.images.length ? `/uploads/${l.images[0].filename}` : `/placeholder/${l.id}.svg`);
app.locals.year = new Date().getFullYear();

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'self'",
  });
  res.locals.path = req.path;
  res.locals.query = req.query;
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d' }));
app.use('/uploads', express.static(store.UPLOAD_DIR, { maxAge: '7d', fallthrough: false }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Generated placeholder image for listings without photos.
app.get('/placeholder/:id.svg', (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const hues = [210, 160, 25, 280, 340, 190];
  const h = hues[id % hues.length];
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500">
      <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="hsl(${h},55%,82%)"/><stop offset="1" stop-color="hsl(${h},45%,62%)"/>
      </linearGradient></defs>
      <rect width="800" height="500" fill="url(#g)"/>
      <rect y="400" width="800" height="100" fill="hsl(${h},30%,45%)" opacity=".35"/>
      <g fill="#fff" opacity=".92">
        <polygon points="400,120 590,260 210,260"/>
        <rect x="250" y="255" width="300" height="150"/>
      </g>
      <g fill="hsl(${h},35%,40%)">
        <rect x="370" y="320" width="60" height="85" rx="4"/>
        <rect x="280" y="290" width="60" height="50" rx="3"/>
        <rect x="460" y="290" width="60" height="50" rx="3"/>
      </g>
    </svg>`
  );
});

// ---------- public pages ----------
app.get('/', (req, res) => {
  res.render('home', { title: 'Find your next home', featured: store.featuredListings(6), cities: store.cities() });
});

app.get('/listings', (req, res) => {
  const page = parseInt(req.query.page, 10) || 1;
  const result = store.searchListings(req.query, { page });
  res.render('listings', { title: 'Browse properties', ...result, cities: store.cities() });
});

app.get('/listings/:id', (req, res, next) => {
  const listing = store.getListing(parseInt(req.params.id, 10));
  if (!listing) return next();
  res.render('listing', {
    title: listing.title,
    listing,
    similar: store.similarListings(listing),
    sent: req.query.sent === '1',
    errors: [],
    form: {},
  });
});

app.get('/about', (req, res) => res.render('about', { title: 'About us' }));
app.get('/contact', (req, res) =>
  res.render('contact', { title: 'Contact us', sent: req.query.sent === '1', errors: [], form: {} })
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
  // Honeypot: bots fill every field, people never see this one.
  const isBot = Boolean(req.body.website);
  const listingId = parseInt(req.body.listing_id, 10) || null;
  const listing = listingId ? store.getListing(listingId) : null;
  if (listingId && !listing) return next();
  const back = listing ? `/listings/${listing.id}` : '/contact';
  const { form, errors } = validateInquiry(req.body);

  if (errors.length) {
    res.status(400);
    if (listing) {
      return res.render('listing', { title: listing.title, listing, similar: store.similarListings(listing), sent: false, errors, form });
    }
    return res.render('contact', { title: 'Contact us', sent: false, errors, form });
  }
  if (!isBot) store.createInquiry({ listing_id: listingId, ...form });
  res.redirect(303, `${back}?sent=1#inquiry`);
});

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// ---------- admin ----------
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) {
    return res.status(503).type('text').send('Admin is disabled: set the ADMIN_PASSWORD environment variable.');
  }
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString();
    const idx = decoded.indexOf(':');
    if (idx > -1 && safeEqual(decoded.slice(0, idx), ADMIN_USER) && safeEqual(decoded.slice(idx + 1), ADMIN_PASSWORD)) {
      return next();
    }
  }
  res.set('WWW-Authenticate', 'Basic realm="Admin", charset="UTF-8"').status(401).send('Authentication required');
}

// Browsers send Basic credentials automatically, so block cross-site form posts.
function sameOrigin(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.get('origin') || req.get('referer');
  if (!origin) return next();
  try {
    if (new URL(origin).host === req.get('host')) return next();
  } catch { /* fall through */ }
  res.status(403).send('Cross-site request blocked');
}

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const upload = multer({
  storage: multer.diskStorage({
    destination: store.UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + IMAGE_TYPES[file.mimetype]),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 20 },
  fileFilter: (req, file, cb) => cb(null, Boolean(IMAGE_TYPES[file.mimetype])),
});

function removeUploads(filenames) {
  for (const f of filenames) fs.rm(path.join(store.UPLOAD_DIR, path.basename(f)), { force: true }, () => {});
}

function readListingForm(body) {
  const int = (v, d = 0) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
  const data = {
    title: String(body.title || '').trim().slice(0, 200),
    deal_type: body.deal_type === 'rent' ? 'rent' : 'sale',
    property_type: store.PROPERTY_TYPES.includes(body.property_type) ? body.property_type : 'house',
    status: ['active', 'pending', 'sold'].includes(body.status) ? body.status : 'active',
    price: int(body.price),
    address: String(body.address || '').trim().slice(0, 300),
    city: String(body.city || '').trim().slice(0, 100),
    bedrooms: int(body.bedrooms),
    bathrooms: Number.isFinite(parseFloat(body.bathrooms)) ? parseFloat(body.bathrooms) : 0,
    area_sqft: int(body.area_sqft),
    year_built: int(body.year_built, null),
    description: String(body.description || '').trim().slice(0, 20000),
    featured: body.featured ? 1 : 0,
  };
  const errors = [];
  if (!data.title) errors.push('Title is required.');
  if (!data.city) errors.push('City is required.');
  if (data.price <= 0) errors.push('Price must be greater than zero.');
  return { data, errors };
}

const admin = express.Router();
admin.use(requireAdmin, sameOrigin);

admin.get('/', (req, res) => {
  const result = store.searchListings(req.query, { page: parseInt(req.query.page, 10) || 1, perPage: 50, includeInactive: true });
  res.render('admin/index', { title: 'Admin', ...result, stats: store.stats() });
});

admin.get('/listings/new', (req, res) =>
  res.render('admin/form', { title: 'New listing', listing: { deal_type: 'sale', property_type: 'house', status: 'active', images: [] }, errors: [] })
);

admin.post('/listings', upload.array('images', 20), (req, res) => {
  const { data, errors } = readListingForm(req.body);
  const files = (req.files || []).map((f) => f.filename);
  if (errors.length) {
    removeUploads(files);
    return res.status(400).render('admin/form', { title: 'New listing', listing: { ...data, images: [] }, errors });
  }
  const id = store.createListing(data);
  store.addImages(id, files);
  res.redirect(303, `/admin/listings/${id}/edit?saved=1`);
});

admin.get('/listings/:id/edit', (req, res, next) => {
  const listing = store.getListing(parseInt(req.params.id, 10));
  if (!listing) return next();
  res.render('admin/form', { title: `Edit: ${listing.title}`, listing, errors: [], saved: req.query.saved === '1' });
});

admin.post('/listings/:id', upload.array('images', 20), (req, res, next) => {
  const existing = store.getListing(parseInt(req.params.id, 10));
  const files = (req.files || []).map((f) => f.filename);
  if (!existing) {
    removeUploads(files);
    return next();
  }
  const { data, errors } = readListingForm(req.body);
  if (errors.length) {
    removeUploads(files);
    return res.status(400).render('admin/form', { title: `Edit: ${existing.title}`, listing: { ...existing, ...data }, errors });
  }
  store.updateListing(existing.id, data);
  store.addImages(existing.id, files);
  res.redirect(303, `/admin/listings/${existing.id}/edit?saved=1`);
});

admin.post('/listings/:id/delete', (req, res) => {
  removeUploads(store.deleteListing(parseInt(req.params.id, 10)));
  res.redirect(303, '/admin');
});

admin.post('/images/:id/delete', (req, res) => {
  const img = store.deleteImage(parseInt(req.params.id, 10));
  if (img) removeUploads([img.filename]);
  res.redirect(303, img ? `/admin/listings/${img.listing_id}/edit` : '/admin');
});

admin.get('/inquiries', (req, res) => res.render('admin/inquiries', { title: 'Inquiries', inquiries: store.listInquiries() }));

admin.post('/inquiries/:id', (req, res) => {
  store.setInquiryHandled(parseInt(req.params.id, 10), req.body.handled === '1');
  res.redirect(303, '/admin/inquiries');
});

app.use('/admin', admin);

// ---------- errors ----------
app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: "We couldn't find that page." }));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).render('error', { title: 'Upload problem', message: err.message });
  }
  if (err.status === 404 || err.statusCode === 404) {
    return res.status(404).render('error', { title: 'Page not found', message: "We couldn't find that page." });
  }
  console.error(err);
  res.status(500).render('error', { title: 'Something went wrong', message: 'Please try again in a moment.' });
});

if (require.main === module) {
  app.listen(PORT, HOST, () => console.log(`${SITE_NAME} listening on http://${HOST}:${PORT}`));
}

module.exports = app;
