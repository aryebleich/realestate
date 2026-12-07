'use strict';
// Listing + inquiry management, shared by the user dashboard and the admin
// area. `scopeOf(req)` decides whose data is visible: the signed-in user's id
// on /dashboard, or store.ALL_USERS on /admin (after the admin-role check).
// Records outside the scope answer 404, so their existence is not revealed.

const express = require('express');
const store = require('../db');
const { upload, removeUploads, readListingForm } = require('../lib/uploads');
const { geocode } = require('../lib/geocode');

module.exports = function manageRouter({ basePath, scopeOf, area, geocoder = {} }) {
  const r = express.Router();
  const isAdmin = area === 'admin';
  const view = (res, name, locals) => res.render(name, { basePath, area, ...locals });

  r.get('/', (req, res) => {
    const owner = scopeOf(req);
    const result = store.searchOwnedListings(owner, req.query, { page: parseInt(req.query.page, 10) || 1 });
    view(res, 'manage/index', { title: isAdmin ? 'Admin' : 'My dashboard', ...result, stats: store.stats(owner) });
  });

  // Finds an address on the map for the listing form's pin.
  r.get('/geocode', async (req, res) => {
    try {
      res.json(await geocode(req.query.q, geocoder));
    } catch (err) {
      if (!err.status) console.error('[geocode]', err.message);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Address search failed.' });
    }
  });

  r.get('/listings/new', (req, res) =>
    view(res, 'manage/form', {
      title: 'New listing',
      listing: { deal_type: 'sale', property_type: 'house', status: 'active', images: [] },
      errors: [],
    })
  );

  r.post('/listings', upload.array('images', 20), (req, res) => {
    const { data, errors } = readListingForm(req.body);
    const files = (req.files || []).map((f) => f.filename);
    if (!isAdmin) data.featured = 0; // only admins can feature on the home page
    if (errors.length) {
      removeUploads(files);
      return res.status(400).render('manage/form', { basePath, area, title: 'New listing', listing: { ...data, images: [] }, errors });
    }
    const id = store.createListing(req.user.id, data);
    store.addImages(id, req.user.id, files);
    res.redirect(303, `${basePath}/listings/${id}/edit?saved=1`);
  });

  r.get('/listings/:id/edit', (req, res, next) => {
    const listing = store.getOwnedListing(parseInt(req.params.id, 10), scopeOf(req));
    if (!listing) return next();
    view(res, 'manage/form', { title: `Edit: ${listing.title}`, listing, errors: [], saved: req.query.saved === '1' });
  });

  r.post('/listings/:id', upload.array('images', 20), (req, res, next) => {
    const owner = scopeOf(req);
    const files = (req.files || []).map((f) => f.filename);
    const existing = store.getOwnedListing(parseInt(req.params.id, 10), owner);
    if (!existing) {
      removeUploads(files);
      return next();
    }
    const { data, errors } = readListingForm(req.body);
    if (!isAdmin) data.featured = existing.featured;
    if (errors.length) {
      removeUploads(files);
      return res.status(400).render('manage/form', {
        basePath, area, title: `Edit: ${existing.title}`, listing: { ...existing, ...data }, errors,
      });
    }
    store.updateListing(existing.id, owner, data);
    store.addImages(existing.id, owner, files);
    res.redirect(303, `${basePath}/listings/${existing.id}/edit?saved=1`);
  });

  r.post('/listings/:id/delete', (req, res, next) => {
    const files = store.deleteListing(parseInt(req.params.id, 10), scopeOf(req));
    if (files === null) return next();
    removeUploads(files);
    res.redirect(303, basePath);
  });

  r.post('/images/:id/delete', (req, res, next) => {
    const img = store.deleteImage(parseInt(req.params.id, 10), scopeOf(req));
    if (!img) return next();
    removeUploads([img.filename]);
    res.redirect(303, `${basePath}/listings/${img.listing_id}/edit`);
  });

  r.get('/inquiries', (req, res) =>
    view(res, 'manage/inquiries', { title: 'Inquiries', inquiries: store.listInquiries(scopeOf(req)) })
  );

  r.post('/inquiries/:id', (req, res, next) => {
    const ok = store.setInquiryHandled(parseInt(req.params.id, 10), scopeOf(req), req.body.handled === '1');
    if (!ok) return next();
    res.redirect(303, `${basePath}/inquiries`);
  });

  return r;
};
