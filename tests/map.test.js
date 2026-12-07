'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { geocode, _reset } = require('../lib/geocode');
const { readListingForm } = require('../lib/uploads');

test('listing form reads a map pin, and only both coordinates together', () => {
  const base = { title: 'T', city: 'Austin', price: '1' };
  assert.deepEqual(
    (({ latitude, longitude }) => ({ latitude, longitude }))(readListingForm({ ...base, latitude: '30.2671534', longitude: '-97.743' }).data),
    { latitude: 30.267153, longitude: -97.743 });
  const half = readListingForm({ ...base, latitude: '30.1', longitude: '' });
  assert.equal(half.data.latitude, null);
  assert.ok(half.errors.some((e) => /latitude and longitude/.test(e)));
  const bad = readListingForm({ ...base, latitude: '120', longitude: '10' });
  assert.equal(bad.data.latitude, null);
  assert.ok(bad.errors.length);
  const none = readListingForm(base);
  assert.equal(none.data.latitude, null);
  assert.deepEqual(none.errors, []);
});

test('geocoder sends a named User-Agent, caches, and limits its rate', async () => {
  _reset();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), ua: opts.headers['User-Agent'] });
    return { ok: true, json: async () => [{ lat: '30.1', lon: '-97.2', display_name: 'Somewhere, Austin' }] };
  };
  let t = 10_000;
  const opts = { fetchImpl, userAgent: 'Test Realty listing map', now: () => t };
  assert.deepEqual(await geocode('1 Main St, Austin', opts), { lat: 30.1, lng: -97.2, label: 'Somewhere, Austin' });
  assert.match(calls[0].url, /^https:\/\/nominatim\.openstreetmap\.org\/search\?q=1\+Main\+St%2C\+Austin&format=jsonv2&limit=1/);
  assert.equal(calls[0].ua, 'Test Realty listing map');
  await geocode('1 Main St, Austin', opts); // cached
  assert.equal(calls.length, 1);
  await assert.rejects(geocode('2 Main St, Austin', opts), { status: 429 });
  t += 2000;
  const notFound = { ...opts, fetchImpl: async () => ({ ok: true, json: async () => [] }) };
  await assert.rejects(geocode('nowhere', notFound), { status: 404 });
  await assert.rejects(geocode('x', { url: 'off' }), { status: 503 });
  await assert.rejects(geocode('  ', opts), { status: 400 });
});
