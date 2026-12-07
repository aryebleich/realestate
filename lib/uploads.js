'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');
const store = require('../db');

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
  for (const f of filenames || []) fs.rm(path.join(store.UPLOAD_DIR, path.basename(f)), { force: true }, () => {});
}

const coord = (v, max) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && Math.abs(n) <= max ? Math.round(n * 1e6) / 1e6 : null;
};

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
    latitude: coord(body.latitude, 90),
    longitude: coord(body.longitude, 180),
  };
  // A map pin needs both coordinates.
  if (data.latitude === null || data.longitude === null) { data.latitude = null; data.longitude = null; }
  const errors = [];
  if (!data.title) errors.push('Title is required.');
  if (!data.city) errors.push('City is required.');
  if (data.price <= 0) errors.push('Price must be greater than zero.');
  if ((String(body.latitude || '').trim() || String(body.longitude || '').trim()) && data.latitude === null) {
    errors.push('Map location: enter both latitude and longitude, or click the map.');
  }
  return { data, errors };
}

module.exports = { upload, removeUploads, readListingForm };
