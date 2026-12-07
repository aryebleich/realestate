'use strict';
// Runs an MLS sync from the command line.
//   npm run mls:sync                 every configured feed (incremental, or full when due)
//   npm run mls:sync -- --full       full resync of every feed
//   npm run mls:sync -- --feed=austin
//   npm run mls:sync -- --status     show feed health only
const { mlsSettings } = require('../lib/mls/config');
const S = require('../lib/mls/store');
const sync = require('../lib/mls/sync');

(async () => {
  const args = process.argv.slice(2);
  const settings = mlsSettings();
  if (!settings.feeds.length) {
    console.log('No MLS feed configured. Set MLS_PROVIDER and the feed settings (docs/MLS.md).');
    return;
  }
  S.ensureFeeds(settings.feeds);
  const only = (args.find((a) => a.startsWith('--feed=')) || '').slice(7);
  const feeds = S.listFeeds().filter((f) => f.enabled && (!only || f.key === only));
  if (args.includes('--status')) {
    for (const f of feeds) console.log(`${f.key}: last success ${f.last_success_at || 'never'}, failures ${f.consecutive_failures}${f.last_error ? `, last error: ${f.last_error}` : ''}`);
    return;
  }
  let failed = false;
  for (const f of feeds) {
    const cfg = settings.feeds.find((c) => c.key === f.key);
    const run = await sync.syncFeed(f, { settings, feedConfig: cfg, trigger: 'cli', mode: args.includes('--full') ? 'full' : undefined,
      publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '') });
    if (run.skipped) { console.log(`${f.key}: skipped (${run.reason})`); continue; }
    console.log(`${f.key}: ${run.mode} ${run.status} — ${run.fetched} fetched, ${run.created} new, ${run.updated} updated, ${run.removed} removed, ${run.skipped} skipped, ${run.photos_cached} photos`);
    if (run.status === 'failed') failed = true;
  }
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.error(`MLS sync failed: ${err.message}`);
  process.exitCode = 1;
});
