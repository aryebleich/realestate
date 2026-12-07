'use strict';
// MLS integration tests against recorded RESO Web API responses
// (tests/fixtures/mls), served by a local fake server. No live MLS and no
// real credentials: the client ID and secret below exist only in the fake.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// A test board: the default RESO mapping, plus a prohibited field and no
// retention purge (the fixtures' dates would otherwise age out over time).
const boardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-boards-'));
fs.writeFileSync(path.join(boardDir, 'test_board.json'), JSON.stringify({
  display: { prohibitedFields: ['list_agent_name'] },
  retention: { inactiveDays: 0 },
}));
process.env.MLS_BOARD_DIR = boardDir;

const test = require('node:test');
const assert = require('node:assert/strict');
const { store, startServer, testConfig, client, makeUser } = require('./helpers');
const { startFakeReso, load, CLIENT_SECRET } = require('./mls-fake-server');
const R = require('../lib/resources');
const S = require('../lib/mls/store');
const sync = require('../lib/mls/sync');
const analytics = require('../lib/mls/analytics');
const { loadBoard } = require('../lib/mls/config');
const { mapListing, mapMedia, normalizeStatus, isDeleted } = require('../lib/mls/mapping');
const { request, MlsAuthError } = require('../lib/mls/http');

const db = store.db;
const WEBHOOK_SECRET = 'webhook-secret-for-tests';
let fake;
let srv;
let feed;
let settings;
const who = {};
const noSleep = { sleep: async () => {} };

const listing = (key) => db.prepare('SELECT * FROM mls_listings WHERE listing_key = ?').get(key);
const runSync = (mode, extra = {}) => sync.syncFeed(S.getFeed(feed.id), { settings, feedConfig: settings.feeds[0], trigger: 'test', mode, httpOpts: noSleep, publicBaseUrl: 'https://realestate.test', ...extra });

/** Captures console output while fn runs. */
async function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(' '));
  try { return { result: await fn(), lines }; } finally { Object.assign(console, orig); }
}

/** The feed after an incremental change set: changed records replace by key. */
function withChanges() {
  const initial = load('property-initial').value;
  const changes = load('property-changes').value;
  const byKey = new Map(initial.map((r) => [r.ListingKey, r]));
  const extra = [];
  for (const c of changes) (c.ListingKey ? byKey.set(c.ListingKey, c) : extra.push(c));
  return [...byKey.values(), ...extra];
}

test.before(async () => {
  fake = await startFakeReso();
  settings = { feeds: [fake.feedConfig()], syncMinutes: 0, fullSyncDays: 7, photoBatch: 100, webhookSecret: WEBHOOK_SECRET };
  srv = await startServer(testConfig({ mls: settings }));
  feed = S.getFeedByKey('test');
  for (const name of ['admin', 'manager', 'owner', 'buyer', 'resident']) who[name] = makeUser(name);
  store.setUserRole(who.admin.user.id, 'admin');
  R.grantRole(who.manager.user.id, 'property_manager');
  R.grantRole(who.owner.user.id, 'owner');
});
test.after(async () => {
  await srv.close();
  await fake.close();
});

test('field mapping follows the board config', () => {
  const board = loadBoard('test_board');
  const raw = load('property-initial').value.find((r) => r.ListingKey === 'alpha');
  const m = mapListing(board, raw);
  assert.equal(m.listing_key, 'alpha');
  assert.equal(m.listing_id, 'MLS1001');
  assert.equal(m.status, 'active');
  assert.equal(m.list_price_cents, 45000000);
  assert.equal(m.property_type, 'residential');
  assert.equal(m.bedrooms, 3);
  assert.equal(m.bathrooms, 2);
  assert.equal(m.living_area_sqft, 1800);
  assert.equal(m.lot_size_sqft, 10890, '0.25 acres in square feet');
  assert.equal(m.address, '100 Alpha St', 'address joined from its parts');
  assert.equal(m.list_agent_name, 'Ana Lopez');
  assert.equal(m.list_office_name, 'Lone Star Realty');
  assert.equal(m.days_on_market, 20);
  assert.equal(m.modification_ts, '2026-11-01T10:00:00Z');
  assert.equal(m.idx_display, 1);
  assert.equal(mapMedia(board, raw.Media).length, 2);

  // Status lifecycle mapping.
  const statuses = { 'Coming Soon': 'coming_soon', Active: 'active', 'Active Under Contract': 'under_contract', Pending: 'pending',
    Closed: 'sold', Withdrawn: 'withdrawn', Canceled: 'withdrawn', Expired: 'expired', 'Something New': 'unknown' };
  for (const [mls, ours] of Object.entries(statuses)) assert.equal(normalizeStatus(board, mls), ours, mls);
  assert.equal(isDeleted(board, { StandardStatus: 'Delete' }), true);

  // Records the sync cannot key are rejected, not guessed.
  assert.throws(() => mapListing(board, { StandardStatus: 'Active', ModificationTimestamp: '2026-01-01T00:00:00Z' }), /no ListingKey/);
  assert.throws(() => mapListing(board, { ListingKey: 'x', ModificationTimestamp: 'yesterday' }), /no readable ModificationTimestamp/);
  // DOM computed from the list date when the feed does not send it.
  const computed = mapListing(board, { ...raw, DaysOnMarket: null, CumulativeDaysOnMarket: null }, { today: '2026-10-11' });
  assert.equal(computed.days_on_market, 10);
});

test('first sync is a full sync: listings, media, photos, open houses and history', async () => {
  fake.setRecords('property-initial');
  fake.state.pageSize = 5; // force several pages with nextLink
  const run = await runSync();
  assert.equal(run.status, 'ok', run.error_message);
  assert.equal(run.mode, 'full');
  assert.equal(run.fetched, 12);
  assert.equal(run.created, 12);
  assert.equal(run.skipped, 0);
  assert.ok(fake.state.requests.filter((r) => r.path === '/odata/Property').length >= 3, 'followed nextLink pages');
  assert.ok(fake.state.requests.some((r) => r.path === '/token'), 'used OAuth client credentials');

  const alpha = listing('alpha');
  assert.equal(alpha.status, 'active');
  const media = db.prepare('SELECT * FROM mls_media WHERE mls_listing_id = ? ORDER BY position').all(alpha.id);
  assert.equal(media.length, 2);
  assert.ok(media.every((m) => m.file_name && m.thumb_name && m.fetched_at), 'photos cached with thumbnails');
  for (const m of media) {
    assert.ok(fs.existsSync(path.join(S.MEDIA_DIR, m.file_name)));
    assert.ok(fs.existsSync(path.join(S.MEDIA_DIR, m.thumb_name)));
  }
  const oh = db.prepare('SELECT * FROM mls_open_houses WHERE mls_listing_id = ?').all(alpha.id);
  assert.equal(oh.length, 2, 'both open houses stored');
  assert.deepEqual(db.prepare("SELECT change FROM mls_status_history WHERE mls_listing_id = ?").all(alpha.id).map((h) => h.change), ['new']);

  const f = S.getFeed(feed.id);
  assert.equal(f.cursor_ts, '2026-11-06T09:00:00Z', 'cursor at the newest modification');
  assert.equal(f.cursor_key, 'lima');
  assert.ok(f.last_full_sync_at && f.last_success_at);
  assert.equal(f.consecutive_failures, 0);
});

test('incremental sync asks only for changes since the cursor and records status/price changes', async () => {
  fake.state.requests.length = 0;
  fake.state.records = withChanges();
  const ourBefore = snapshotOurTables();
  const bravoFiles = db.prepare('SELECT file_name FROM mls_media m JOIN mls_listings l ON l.id = m.mls_listing_id WHERE l.listing_key = ?').all('bravo');
  const run = await runSync('incremental');
  assert.equal(run.status, 'ok', run.error_message);
  assert.equal(run.mode, 'incremental');
  const propertyCalls = fake.state.requests.filter((r) => r.path === '/odata/Property');
  assert.ok(propertyCalls.length >= 1);
  assert.equal(propertyCalls[0].query.$filter, 'ModificationTimestamp ge 2026-11-06T09:00:00Z');

  // alpha: price cut and now under contract.
  const alpha = listing('alpha');
  assert.equal(alpha.status, 'under_contract');
  assert.equal(alpha.list_price_cents, 43500000);
  const history = db.prepare('SELECT status, list_price_cents, change FROM mls_status_history WHERE mls_listing_id = ? ORDER BY at, id').all(alpha.id);
  assert.deepEqual(history.map((h) => h.change), ['new', 'status_price']);
  assert.equal(history[1].list_price_cents, 43500000);

  // bravo was deleted from the feed: gone, with its cached photos.
  assert.equal(listing('bravo'), undefined);
  assert.equal(bravoFiles.length, 0, 'bravo had no photos');
  // mike is new; the record without a ListingKey is skipped, not stored.
  assert.ok(listing('mike'));
  assert.equal(run.created, 1);
  assert.equal(run.removed, 1);
  assert.equal(run.skipped, 1);
  assert.equal(S.getFeed(feed.id).cursor_key, 'mike');

  // Our own records are never touched by a sync.
  assert.deepEqual(snapshotOurTables(), ourBefore);

  // Running again changes nothing.
  const again = await runSync('incremental');
  assert.equal(again.created + again.updated + again.removed, 0);
});

test('full resync deletes listings that disappeared from the feed', async () => {
  const charlie = listing('charlie');
  const files = db.prepare('SELECT file_name, thumb_name FROM mls_media WHERE mls_listing_id = ?').all(charlie.id);
  assert.ok(files.length && files[0].file_name);
  fake.state.records = withChanges().filter((r) => r.ListingKey !== 'charlie' && r.ListingKey);
  const run = await runSync('full');
  assert.equal(run.status, 'ok', run.error_message);
  assert.equal(run.removed, 1);
  assert.equal(listing('charlie'), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mls_status_history WHERE mls_listing_id = ?').get(charlie.id).n, 0);
  for (const f of files) assert.equal(fs.existsSync(path.join(S.MEDIA_DIR, f.file_name)), false, 'cached photo deleted');
  assert.ok(listing('alpha') && listing('mike'));
});

test('a full resync with unreadable records deletes nothing', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM mls_listings').get().n;
  fake.state.records = [...fake.state.records.filter((r) => r.ListingKey !== 'delta'), { StandardStatus: 'Active', ModificationTimestamp: '2026-11-11T00:00:00Z' }];
  const run = await runSync('full');
  assert.equal(run.status, 'partial');
  assert.equal(run.removed, 0);
  assert.ok(listing('delta'), 'kept, because the feed may only have hidden it behind a bad record');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mls_listings').get().n, before);
  fake.state.records = fake.state.records.filter((r) => r.ListingKey);
  fake.state.records.push(load('property-initial').value.find((r) => r.ListingKey === 'delta'));
});

test('rate limits and server errors are retried; an expired token is refreshed', async () => {
  fake.state.failQueue = [429, 503, 500];
  let run = await runSync('incremental');
  assert.equal(run.status, 'ok', run.error_message);

  fake.revokeTokens();
  const tokensBefore = fake.state.tokenCount;
  run = await runSync('incremental');
  assert.equal(run.status, 'ok', run.error_message);
  assert.equal(fake.state.tokenCount, tokensBefore + 1, 'fetched a new token after the 401');
});

test('rejected credentials fail the run, back off, alert admins and never reach the logs', async () => {
  fake.revokeTokens();
  fake.state.rejectClient = true;
  const alertsFor = (uid) => db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'mls_sync_alert' AND to_user_id = ?").get(uid).n;
  const outboxBefore = alertsFor(who.admin.user.id);
  const { result: run, lines } = await captureLogs(() => runSync('incremental'));
  fake.state.rejectClient = false;
  assert.equal(run.status, 'failed');
  assert.equal(run.error_class, 'MlsAuthError');
  assert.match(run.error_message, /rejected/);
  const f = S.getFeed(feed.id);
  assert.equal(f.consecutive_failures, 1);
  assert.ok(Date.parse(f.next_attempt_at) - Date.now() > 5 * 3600 * 1000, 'credential errors back off for hours');
  assert.equal(alertsFor(who.admin.user.id), outboxBefore + 1, 'each admin alerted once');

  const everything = [...lines, JSON.stringify(db.prepare('SELECT * FROM mls_sync_runs').all()), JSON.stringify(db.prepare('SELECT * FROM mls_feeds').all()),
    JSON.stringify(db.prepare('SELECT * FROM email_outbox').all())].join('\n');
  assert.doesNotMatch(everything, new RegExp(CLIENT_SECRET));
  assert.doesNotMatch(everything, /recorded-access-token/);
  assert.ok(sync.dueFeeds({ syncMinutes: 0 }).every((x) => x.id !== feed.id), 'not due while backing off');

  db.prepare('UPDATE mls_feeds SET next_attempt_at = NULL WHERE id = ?').run(feed.id);
  const recovered = await runSync('incremental');
  assert.equal(recovered.status, 'ok');
  assert.equal(S.getFeed(feed.id).consecutive_failures, 0);
  assert.equal(S.getFeed(feed.id).last_error, null);
});

test('an outage mid-sync keeps the pages already stored and resumes from the cursor', async () => {
  fake.state.pageSize = 2;
  fake.state.records = fake.state.records.map((r) => (r.ListingKey && ['juliet', 'kilo', 'lima'].includes(r.ListingKey)
    ? { ...r, ModificationTimestamp: '2026-11-20T10:00:00.000Z', ListPrice: r.ListPrice + 1000 } : r));
  // The incremental run will see 3 changed records + the cursor record: 2 pages of 2.
  fake.state.pageRequests = 0;
  fake.state.failAfterPages = { pages: 1, status: 500 };
  const run1 = await runSync('incremental');
  assert.equal(run1.status, 'partial');
  assert.ok(run1.updated >= 1);
  const cursor = S.getFeed(feed.id).cursor_ts;
  assert.equal(cursor, '2026-11-20T10:00:00Z', 'cursor moved past the stored page');
  fake.state.failAfterPages = null;
  db.prepare('UPDATE mls_feeds SET next_attempt_at = NULL WHERE id = ?').run(feed.id);
  const run2 = await runSync('incremental');
  assert.equal(run2.status, 'ok');
  assert.equal(listing('lima').list_price_cents, 48100000);
  fake.state.pageSize = null;
});

test('a changed schema stops the sync instead of storing garbage', async () => {
  const saved = fake.state.records;
  fake.state.records = Array.from({ length: 8 }, (_, i) => ({ Id: `x${i}`, Status: 'Active', Updated: '2026-12-01T00:00:00Z', ModificationTimestamp: '2026-12-01T00:00:00Z' }));
  const before = db.prepare('SELECT COUNT(*) AS n FROM mls_listings').get().n;
  const run = await runSync('incremental');
  assert.equal(run.status, 'partial');
  assert.equal(run.error_class, 'MlsSchemaError');
  assert.match(run.error_message, /format may have changed/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mls_listings').get().n, before);
  fake.state.records = saved;
  db.prepare('UPDATE mls_feeds SET next_attempt_at = NULL, consecutive_failures = 0 WHERE id = ?').run(feed.id);
});

test('http client: Retry-After, no credentials or query strings in errors', async () => {
  let calls = 0;
  const waits = [];
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '2' } });
    return new Response('{"value":[]}', { status: 200 });
  };
  const json = await request('https://api.example.test/odata/Property?access_token=SECRET123', { fetchImpl, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(json, { value: [] });
  assert.equal(waits[0], 2000);
  await assert.rejects(
    request('https://api.example.test/odata/Property?access_token=SECRET123', { fetchImpl: async () => new Response('', { status: 403 }), sleep: async () => {} }),
    (err) => err instanceof MlsAuthError && !/SECRET123/.test(err.message) && /api\.example\.test\/odata\/Property/.test(err.message),
  );
});

test('public pages follow IDX display rules', async () => {
  const anon = client(srv.base);
  const list = await anon('/mls?city=Austin');
  assert.equal(list.status, 200);
  assert.match(list.text, /Listing courtesy of Lone Star Realty/, 'broker attribution on results');
  assert.match(list.text, /deemed reliable but is not guaranteed/, 'MLS disclaimer');
  assert.match(list.text, /Data last updated/);
  assert.doesNotMatch(list.text, /\/mls\/\d+"[^>]*>[\s\S]{0,400}\$999,000/, 'listing not allowed on the internet is hidden');
  assert.match(list.text, /Address withheld by the seller/);

  const ids = Object.fromEntries(db.prepare('SELECT listing_key, id FROM mls_listings').all().map((r) => [r.listing_key, r.id]));
  assert.equal((await anon(`/mls/${ids.foxtrot}`)).status, 404, 'no internet display');
  assert.equal((await anon(`/mls/${ids.delta}`)).status, 404, 'sold listings are not public on this board');
  assert.equal((await anon(`/mls/${ids.juliet}`)).status, 404, 'expired listings are never shown to consumers');
  const golf = await anon(`/mls/${ids.golf}`);
  assert.equal(golf.status, 200);
  assert.doesNotMatch(golf.text, /100 Golf St/, 'withheld address not shown');
  const alpha = await anon(`/mls/${ids.alpha}`);
  assert.equal(alpha.status, 200);
  assert.match(alpha.text, /Listing courtesy of Lone Star Realty/);
  assert.match(alpha.text, /Listing last updated/);
  assert.doesNotMatch(alpha.text, /Ana Lopez/, 'field prohibited by the board config is not displayed');
  assert.match(alpha.text, /\/mls-media\/f\d+-\d+-[0-9a-f]{12}\.jpg/, 'photos served from our cache');
  assert.match(alpha.text, /Refreshments/, 'upcoming open house shown');

  // Signed-in consumers may also see sold listings on this board.
  const buyer = client(srv.base, who.buyer.token);
  assert.equal((await buyer(`/mls/${ids.delta}`)).status, 200);
  assert.equal((await buyer(`/mls/${ids.juliet}`)).status, 404);

  const views = db.prepare("SELECT COUNT(*) AS n FROM mls_access_log WHERE action = 'view' AND mls_listing_id = ?").get(ids.alpha).n;
  assert.ok(views >= 1, 'views are logged');
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM mls_access_log WHERE action = 'search' AND channel = 'web'").get().n >= 1);
});

test('staff see every status; links to our properties survive syncs', async () => {
  const manager = client(srv.base, who.manager.token);
  const pid = (await manager('/api/v1/properties', { method: 'POST', json: { name: 'Alpha House', address_line1: '100 Alpha St', city: 'Austin' } })).json.data.id;
  const uid = (await manager('/api/v1/units', { method: 'POST', json: { property_id: pid, unit_number: '1' } })).json.data.id;
  const alphaId = listing('alpha').id;

  const page = await manager('/app/mls/listings?status=expired');
  assert.equal(page.status, 200);
  assert.match(page.text, /MLS #MLS1010/);
  assert.equal((await manager(`/app/mls/listings/${listing('foxtrot').id}`)).status, 200);
  const api = await manager('/api/v1/mls/listings?per_page=100');
  assert.ok(api.json.data.some((l) => l.listing_key === 'foxtrot'), 'staff API includes non-IDX listings');
  assert.ok(api.json.data.find((l) => l.listing_key === 'alpha').list_agent_name, 'staff see every field');
  assert.equal(api.json.data[0].raw_json, undefined, 'raw records are never exposed');

  const link = await manager(`/app/mls/listings/${alphaId}/link`, { method: 'POST', form: { property_id: String(pid), unit_id: String(uid) } });
  assert.equal(link.status, 303);
  assert.equal(listing('alpha').linked_unit_id, uid);
  // Another manager's property cannot be linked by someone who doesn't manage it.
  const other = makeUser('otherManager');
  R.grantRole(other.user.id, 'property_manager');
  const denied = await client(srv.base, other.token)(`/app/mls/listings/${alphaId}/link`, { method: 'POST', form: { property_id: String(pid) } });
  assert.equal(denied.status, 400);

  const unitBefore = JSON.stringify(db.prepare('SELECT * FROM units WHERE id = ?').get(uid));
  fake.state.records = fake.state.records.map((r) => (r.ListingKey === 'alpha' ? { ...r, ModificationTimestamp: '2026-11-25T00:00:00.000Z', ListPrice: 429000 } : r));
  await runSync('incremental');
  assert.equal(listing('alpha').list_price_cents, 42900000);
  assert.equal(listing('alpha').linked_unit_id, uid, 'sync kept the link');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM units WHERE id = ?').get(uid)), unitBefore, 'sync did not touch our unit');

  // Consumers and residents cannot use the staff pages.
  assert.equal((await client(srv.base, who.buyer.token)('/app/mls/listings')).status, 403);
  const buyerApi = await client(srv.base, who.buyer.token)('/api/v1/mls/listings?per_page=100');
  assert.ok(!buyerApi.json.data.some((l) => l.listing_key === 'foxtrot'));
  assert.ok(buyerApi.json.data.every((l) => l.linked_unit_id === undefined && l.history === undefined));
});

test('sync health dashboard and admin actions', async () => {
  const admin = client(srv.base, who.admin.token);
  const page = await admin('/app/mls');
  assert.equal(page.status, 200);
  assert.match(page.text, /Test MLS/);
  assert.match(page.text, /Healthy|failed sync/);
  assert.match(page.text, /Recent runs/);
  assert.doesNotMatch(page.text, new RegExp(CLIENT_SECRET));
  assert.equal((await client(srv.base, who.manager.token)(`/app/mls/feeds/${feed.id}/sync`, { method: 'POST', form: {} })).status, 403, 'only admins run syncs');
  const feedsApi = await client(srv.base, who.manager.token)('/api/v1/mls/feeds');
  assert.equal(feedsApi.status, 200);
  assert.equal(feedsApi.json.data[0].key, 'test');
  assert.doesNotMatch(feedsApi.text, new RegExp(CLIENT_SECRET));
  assert.equal((await client(srv.base, who.buyer.token)('/api/v1/mls/feeds')).status, 403);
});

test('saved searches send alerts for new matches only', async () => {
  const buyer = client(srv.base, who.buyer.token);
  const created = await buyer('/api/v1/mls/saved-searches', { method: 'POST', json: { name: 'Austin 3 beds', criteria: { city: 'Austin', beds: 3 }, alert: 'instant' } });
  assert.equal(created.status, 201, created.text);
  const form = await buyer('/mls/saved', { method: 'POST', form: { query: 'city=Round+Rock', alert: 'none', name: '' } });
  assert.equal(form.status, 303);

  fake.state.records.push({ ...load('property-initial').value.find((r) => r.ListingKey === 'echo'), ListingKey: 'november', ListingId: 'MLS2001',
    StandardStatus: 'Active', ModificationTimestamp: '2026-11-30T09:00:00.000Z', City: 'Austin', BedroomsTotal: 4, ListPrice: 520000, Media: [] });
  fake.state.records.push({ ...load('property-initial').value.find((r) => r.ListingKey === 'echo'), ListingKey: 'oscar', ListingId: 'MLS2002',
    StandardStatus: 'Active', ModificationTimestamp: '2026-11-30T09:05:00.000Z', City: 'Austin', BedroomsTotal: 2, InternetEntireListingDisplayYN: false, Media: [] });
  await runSync('incremental');

  const mail = db.prepare("SELECT * FROM email_outbox WHERE kind = 'mls_search_alert' AND to_user_id = ?").all(who.buyer.user.id);
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, /1 new listing for "Austin 3 beds"/);
  assert.match(mail[0].body_text, new RegExp(`https://realestate.test/mls/${listing('november').id}`));
  assert.doesNotMatch(mail[0].body_text, /MLS2002/);
  const saved = await buyer('/mls/saved');
  assert.match(saved.text, /Austin 3 beds/);
  assert.match(saved.text, /1 new/);
  assert.match(saved.text, /Round Rock/);

  // Nothing new: no second email.
  await runSync('incremental');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'mls_search_alert' AND to_user_id = ?").get(who.buyer.user.id).n, 1);
  // Other people's searches are not reachable.
  const mine = (await buyer('/api/v1/mls/saved-searches')).json.data;
  assert.equal((await client(srv.base, who.resident.token)(`/api/v1/mls/saved-searches/${mine[0].id}`, { method: 'DELETE' })).status, 404);
});

test('market analytics and comps', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const m = analytics.market({ city: 'Austin', property_type: 'residential', months: 6 }, { now });
  // Sold in the window: delta $600k (2600 sqft, 35 DOM) and echo $410k (1700 sqft, 12 DOM).
  assert.equal(m.sold_count, 2);
  assert.equal(m.median_sale_price, 505000);
  assert.equal(m.median_days_on_market, 23.5);
  assert.equal(m.median_price_per_sqft, Math.round(((600000 / 2600 + 410000 / 1700) / 2) * 100) / 100);
  const active = db.prepare("SELECT COUNT(*) AS n FROM mls_listings WHERE city = 'Austin' AND property_type = 'residential' AND status IN ('active','coming_soon')").get().n;
  assert.equal(m.active_count, active);
  assert.equal(m.months_of_supply, Math.round((active / (2 / 6)) * 100) / 100);

  const sale = analytics.comps({ city: 'Austin', property_type: 'residential', beds: 3, sqft: 1700, mode: 'sale' }, { now });
  assert.equal(sale.count, 1, 'echo is the only 3±1 bed sale within ±25% size');
  assert.equal(sale.estimate, 410000);
  const rent = analytics.comps({ city: 'Austin', beds: 3, mode: 'rent' }, { now });
  assert.equal(rent.count, 2, 'a leased and an active rental');
  assert.equal(rent.median_price, 2325);
  assert.equal(analytics.median([3, 1, 2]), 2);
  assert.equal(analytics.median([]), null);
});

test('analytics access and the ROI hand-off', async () => {
  const owner = client(srv.base, who.owner.token);
  const page = await owner('/app/mls/market?city=Austin&beds=3&sqft=1700');
  assert.equal(page.status, 200);
  assert.match(page.text, /Median sale price/);
  assert.match(page.text, /\/roi\?price=\d+&amp;rent=\d+/);
  assert.equal((await owner('/api/v1/mls/comps?city=Austin&beds=3&mode=rent')).status, 200);
  assert.equal((await client(srv.base, who.buyer.token)('/api/v1/mls/market?city=Austin')).status, 403);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM mls_access_log WHERE action IN ('market','comps')").get().n >= 2);
});

test('webhooks need a valid signature and trigger a sync', async () => {
  const anon = client(srv.base);
  const body = JSON.stringify({ event: 'listing.updated' });
  const bad = await anon('/webhooks/mls/test', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mls-signature': 'sha256=00' }, json: undefined });
  assert.equal(bad.status, 401);
  const sig = `sha256=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
  const res = await fetch(`${srv.base}/webhooks/mls/test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mls-signature': sig }, body });
  assert.equal(res.status, 202);
  assert.equal((await fetch(`${srv.base}/webhooks/mls/nope`, { method: 'POST', body })).status, 404);
});

test('purging a feed removes all of its data', async () => {
  const admin = client(srv.base, who.admin.token);
  const wrong = await admin(`/app/mls/feeds/${feed.id}/purge`, { method: 'POST', form: { confirm: 'nope' } });
  assert.equal(wrong.status, 303);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM mls_listings WHERE feed_id = ?').get(feed.id).n > 0);
  const ok = await admin(`/app/mls/feeds/${feed.id}/purge`, { method: 'POST', form: { confirm: 'test' } });
  assert.equal(ok.status, 303);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mls_listings WHERE feed_id = ?').get(feed.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mls_media').get().n, 0);
  assert.equal(fs.readdirSync(S.MEDIA_DIR).length, 0, 'cached photos deleted');
});

function snapshotOurTables() {
  const out = {};
  for (const t of ['listings', 'listing_images', 'properties', 'units', 'leases', 'payments']) {
    out[t] = crypto.createHash('sha256').update(JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all())).digest('hex');
  }
  return out;
}
