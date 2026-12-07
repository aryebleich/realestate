'use strict';
// A local stand-in for an MLS RESO Web API, serving the recorded responses in
// tests/fixtures/mls. It implements just enough OData ($filter on the
// modification timestamp, $orderby, $top/$skip with nextLink, $expand=Media),
// OAuth client credentials, and failure modes the tests switch on.
// No live MLS credentials are used anywhere in the test suite.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const FIXTURES = path.join(__dirname, 'fixtures', 'mls');
const load = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));

const CLIENT_ID = 'fixture-client';
const CLIENT_SECRET = 'fixture-secret-DO-NOT-LOG-7f3a';
// A 1x1 PNG: enough for the photo pipeline (download, resize, thumbnail).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function startFakeReso() {
  const state = {
    records: [],
    openHouses: load('openhouse').value,
    validTokens: new Set(),
    tokenCount: 0,
    rejectClient: false,
    failQueue: [], // statuses to return for the next Property requests, e.g. [429, 503]
    failAfterPages: null, // { pages: n, status } fail every Property page after n pages in a run
    pageRequests: 0,
    requests: [],
    pageSize: null,
  };
  let base = '';
  const rewrite = (records) => records.map((r) => ({
    ...r,
    ...(Array.isArray(r.Media) ? { Media: r.Media.map((m) => ({ ...m, MediaURL: m.MediaURL.replace('https://photos.mls.test', `${base}/photos`) })) } : {}),
  }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, base);
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: Boolean(req.headers.authorization) });
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    if (req.method === 'POST' && url.pathname === '/token') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      if (state.rejectClient || form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET || form.get('grant_type') !== 'client_credentials') {
        return send(401, { error: 'invalid_client' });
      }
      const token = { ...load('token'), access_token: `recorded-access-token-${++state.tokenCount}` };
      state.validTokens.add(token.access_token);
      return send(200, token);
    }

    if (url.pathname.startsWith('/photos/')) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length });
      return res.end(PNG);
    }

    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!state.validTokens.has(token)) return send(401, { error: { code: '401', message: 'token expired' } });

    if (url.pathname === '/odata/Property') {
      state.pageRequests++;
      const fail = state.failQueue.shift();
      if (fail) return send(fail, { error: { message: 'simulated' } }, fail === 429 ? { 'retry-after': '0' } : {});
      if (state.failAfterPages && state.pageRequests > state.failAfterPages.pages) return send(state.failAfterPages.status, { error: { message: 'simulated outage' } });
      const filter = url.searchParams.get('$filter') || '';
      const m = /^ModificationTimestamp ge (\S+)$/.exec(filter);
      if (filter && !m) return send(400, { error: { message: 'unsupported filter' } });
      const since = m ? Date.parse(m[1]) : -Infinity;
      const rows = state.records
        .filter((r) => !r.ModificationTimestamp || Date.parse(r.ModificationTimestamp) >= since)
        .sort((a, b) => String(a.ModificationTimestamp).localeCompare(String(b.ModificationTimestamp)) || String(a.ListingKey).localeCompare(String(b.ListingKey)));
      const top = Math.min(parseInt(url.searchParams.get('$top'), 10) || 200, state.pageSize || 1000);
      const skip = parseInt(url.searchParams.get('$skip'), 10) || 0;
      let page = rewrite(rows.slice(skip, skip + top));
      if (url.searchParams.get('$expand') !== 'Media') page = page.map(({ Media, ...r }) => r);
      const body = { '@odata.context': `${base}/odata/$metadata#Property`, value: page };
      if (skip + top < rows.length) {
        const next = new URL(url);
        next.searchParams.set('$skip', String(skip + top));
        body['@odata.nextLink'] = next.toString();
      }
      return send(200, body);
    }

    if (url.pathname === '/odata/OpenHouse') {
      const keys = [...(url.searchParams.get('$filter') || '').matchAll(/ListingKey eq '((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'"));
      return send(200, { value: state.openHouses.filter((o) => keys.includes(o.ListingKey)) });
    }

    send(404, { error: { message: 'not found' } });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    state,
    base,
    feedConfig: (extra = {}) => ({
      key: 'test', provider: 'reso', name: 'Test MLS', board: 'test_board',
      baseUrl: `${base}/odata`, tokenUrl: `${base}/token`, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET,
      accessToken: '', dataset: '', scope: '', file: '', ...extra,
    }),
    setRecords: (name) => { state.records = load(name).value; },
    revokeTokens: () => state.validTokens.clear(),
    close: () => new Promise((r) => server.close(r)),
    CLIENT_SECRET,
  };
}

module.exports = { startFakeReso, load, CLIENT_SECRET };
