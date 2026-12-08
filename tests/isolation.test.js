'use strict';
// Proves that one user can neither read nor change another user's data,
// through the web pages, the JSON API and the data layer itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const { store, startServer, client, makeUser } = require('./helpers');

let srv, alice, bob, admin, asAlice, asBob, asAdmin, anon, aliceListingId;

const LISTING = {
  title: 'Alice private villa', deal_type: 'sale', property_type: 'house', status: 'active',
  price: '500000', city: 'Springfield', bedrooms: '3', bathrooms: '2', area_sqft: '1800',
};

test.before(async () => {
  srv = await startServer();
  alice = makeUser('Alice');
  bob = makeUser('Bob');
  admin = makeUser('Admin', { adminEmails: [] });
  store.setUserRole(admin.user.id, 'admin');
  asAlice = client(srv.base, alice.token);
  asBob = client(srv.base, bob.token);
  asAdmin = client(srv.base, admin.token);
  anon = client(srv.base);

  const res = await asAlice('/dashboard/listings', { method: 'POST', form: LISTING });
  assert.equal(res.status, 303);
  aliceListingId = Number(res.headers.get('location').match(/listings\/(\d+)/)[1]);
});

test.after(() => srv.close());

test('a new listing belongs to the user who created it', () => {
  assert.equal(store.getPublicListing(aliceListingId).owner_id, alice.user.id);
});

test("Bob's dashboard does not show Alice's listings", async () => {
  const mine = await asAlice('/dashboard');
  assert.match(mine.text, /Alice private villa/);
  const his = await asBob('/dashboard');
  assert.equal(his.status, 200);
  assert.doesNotMatch(his.text, /Alice private villa/);
});

test("Bob cannot open, edit or delete Alice's listing", async () => {
  assert.equal((await asBob(`/dashboard/listings/${aliceListingId}/edit`)).status, 404);

  const edit = await asBob(`/dashboard/listings/${aliceListingId}`, { method: 'POST', form: { ...LISTING, title: 'Hacked' } });
  assert.equal(edit.status, 404);
  assert.equal(store.getPublicListing(aliceListingId).title, 'Alice private villa');

  const del = await asBob(`/dashboard/listings/${aliceListingId}/delete`, { method: 'POST' });
  assert.equal(del.status, 404);
  assert.ok(store.getPublicListing(aliceListingId));
});

test("Bob cannot delete photos on Alice's listing", async () => {
  store.addImages(aliceListingId, alice.user.id, ['photo-test.jpg']);
  const imageId = store.getPublicListing(aliceListingId).images[0].id;
  assert.equal((await asBob(`/dashboard/images/${imageId}/delete`, { method: 'POST' })).status, 404);
  assert.equal(store.getPublicListing(aliceListingId).images.length, 1);
  // ...and cannot attach photos to it through the data layer either
  assert.equal(store.addImages(aliceListingId, bob.user.id, ['evil.jpg']), false);
});

test("inquiries reach only the listing's owner", async () => {
  const sent = await anon('/inquiries', {
    method: 'POST',
    form: { listing_id: String(aliceListingId), name: 'Carol', email: 'carol@example.com', message: 'Secret offer 123' },
  });
  assert.equal(sent.status, 303);

  assert.match((await asAlice('/dashboard/inquiries')).text, /Secret offer 123/);
  assert.doesNotMatch((await asBob('/dashboard/inquiries')).text, /Secret offer 123/);
  assert.equal((await asBob('/api/my/inquiries')).json.length, 0);

  const inquiry = store.listInquiries(alice.user.id)[0];
  const mark = await asBob(`/dashboard/inquiries/${inquiry.id}`, { method: 'POST', form: { handled: '1' } });
  assert.equal(mark.status, 404);
  assert.equal(store.listInquiries(alice.user.id)[0].handled, 0);
});

test('saved properties and saved searches are private', async () => {
  await asAlice(`/saved/listings/${aliceListingId}`, { method: 'POST', form: { action: 'save' } });
  await asAlice('/saved/searches', { method: 'POST', form: { name: 'Alice secret search', query: 'city=Springfield' } });

  const aliceSaved = (await asAlice('/api/saved')).json;
  assert.equal(aliceSaved.listings.length, 1);
  assert.equal(aliceSaved.searches.length, 1);

  const bobSaved = (await asBob('/api/saved')).json;
  assert.deepEqual(bobSaved, { listings: [], searches: [] });
  assert.doesNotMatch((await asBob('/saved')).text, /Alice secret search/);

  const searchId = aliceSaved.searches[0].id;
  assert.equal((await asBob(`/saved/searches/${searchId}/delete`, { method: 'POST' })).status, 404);
  assert.equal(store.listSavedSearches(alice.user.id).length, 1);
});

test('settings are per user', async () => {
  await asAlice('/settings', { method: 'POST', form: { theme: 'dark', display_name: 'Alice A.' } });
  assert.equal((await asAlice('/api/me')).json.settings.theme, 'dark');
  const bobMe = (await asBob('/api/me')).json;
  assert.equal(bobMe.settings.theme, 'system');
  assert.equal(bobMe.email, bob.user.email);
});

test('the JSON API only returns the caller’s own listings', async () => {
  const bobListings = (await asBob('/api/my/listings')).json;
  assert.ok(bobListings.every((l) => l.owner_id === bob.user.id));
  assert.ok(!bobListings.some((l) => l.id === aliceListingId));
});

test('signed-out visitors are sent to sign in; the API answers 401', async () => {
  const page = await anon('/dashboard');
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/?next=%2Fdashboard#sign-in');
  for (const p of ['/saved', '/settings', '/admin']) assert.equal((await anon(p)).status, 303, p);

  const api = await anon('/api/me');
  assert.equal(api.status, 401);
  assert.deepEqual(api.json, { error: 'Sign in required' });
});

test('only admins can use the admin area', async () => {
  assert.equal((await asBob('/admin')).status, 403);
  assert.equal((await asBob('/admin/users')).status, 403);
  const promote = await asBob(`/admin/users/${bob.user.id}/role`, { method: 'POST', form: { role: 'admin' } });
  assert.equal(promote.status, 403);
  assert.equal(store.getUser(bob.user.id).role, 'user');

  const all = await asAdmin('/admin');
  assert.equal(all.status, 200);
  assert.match(all.text, /Alice private villa/);
});

test('the legacy admin password still opens the admin area', async () => {
  const basic = 'Basic ' + Buffer.from('admin:legacy-pass').toString('base64');
  assert.equal((await anon('/admin', { headers: { authorization: basic } })).status, 200);
  const wrong = 'Basic ' + Buffer.from('admin:nope').toString('base64');
  assert.equal((await anon('/admin', { headers: { authorization: wrong } })).status, 303);
});

test('cross-site form posts are rejected', async () => {
  const res = await asAlice(`/dashboard/listings/${aliceListingId}/delete`, {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(res.status, 403);
  assert.ok(store.getPublicListing(aliceListingId));
});

test('the data layer refuses queries without an owner', () => {
  assert.throws(() => store.getOwnedListing(aliceListingId), TypeError);
  assert.throws(() => store.listInquiries(undefined), TypeError);
  assert.throws(() => store.listSavedListings(null), TypeError);
  assert.equal(store.getOwnedListing(aliceListingId, bob.user.id), null);
  assert.equal(store.updateListing(aliceListingId, bob.user.id, { ...LISTING, title: 'x' }), false);
  assert.equal(store.deleteListing(aliceListingId, bob.user.id), null);
});

test('public pages still work for everyone', async () => {
  for (const p of ['/', '/listings', `/listings/${aliceListingId}`, '/about', '/contact', '/healthz', '/version']) {
    assert.equal((await anon(p)).status, 200, p);
  }
});
