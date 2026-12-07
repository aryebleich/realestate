'use strict';
// MLS providers. Which one a feed uses is configuration (MLS_PROVIDER), not
// code: every provider has the same interface.
//
//   provider.properties({ since, pageSize })  async iterator of pages (arrays of
//                                             raw records), oldest change first
//   provider.media(listingKey)                raw media records (when the feed
//                                             does not expand them inline)
//   provider.openHouses(listingKeys)          raw open-house records
//   provider.fetchPhoto(url)                  a fetch Response for a photo
//
// `since` is { ts, key }: the modification timestamp and listing key of the
// last record already stored (the sync cursor), or null for everything.

const fs = require('node:fs');
const { request, MlsAuthError, MlsSchemaError } = require('./http');

const PRESETS = {
  // Bridge Interactive (Zillow): https://bridgedataoutput.com/docs/platform/
  bridge: {
    baseUrl: (c) => c.dataset && `https://api.bridgedataoutput.com/api/v2/OData/${encodeURIComponent(c.dataset)}`,
    auth: 'token',
  },
  // CoreLogic Trestle: https://trestle-documentation.corelogic.com/
  trestle: {
    baseUrl: () => 'https://api-trestle.corelogic.com/trestle/odata',
    tokenUrl: 'https://api-trestle.corelogic.com/trestle/oidc/connect/token',
    scope: 'api',
    auth: 'client_credentials',
  },
  // FBS Spark (replication endpoint): https://sparkplatform.com/docs/reso/overview
  spark: {
    baseUrl: () => 'https://replication.sparkapi.com/Reso/OData',
    auth: 'token',
  },
  // Any RESO Web API (OData) server: set the base URL and credentials.
  reso: { baseUrl: () => null, auth: 'auto' },
};

const PROVIDERS = [...Object.keys(PRESETS), 'file', 'rets'];

/** OAuth2 client-credentials or static bearer-token auth. */
function makeAuth(cfg, httpOpts) {
  const mode = cfg.auth === 'auto' ? (cfg.clientId ? 'client_credentials' : 'token') : cfg.auth;
  if (mode === 'token') {
    if (!cfg.accessToken) throw new MlsAuthError('No access token configured for this feed (MLS_ACCESS_TOKEN).');
    return { headers: async () => ({ authorization: `Bearer ${cfg.accessToken}` }) };
  }
  if (!cfg.clientId || !cfg.clientSecret || !cfg.tokenUrl) {
    throw new MlsAuthError('OAuth client credentials are incomplete for this feed (MLS_CLIENT_ID, MLS_CLIENT_SECRET, MLS_TOKEN_URL).');
  }
  let token = null;
  let expiresAt = 0;
  const refresh = async () => {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret });
    if (cfg.scope) form.set('scope', cfg.scope);
    let json;
    try {
      json = await request(cfg.tokenUrl, {
        ...httpOpts, method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
    } catch (err) {
      if (err.status === 400 || err.status === 401 || err.status === 403) {
        throw new MlsAuthError('The token endpoint rejected the client ID or secret (they may have expired).', { status: err.status });
      }
      throw err;
    }
    if (!json || typeof json.access_token !== 'string') throw new MlsAuthError('The token endpoint did not return an access token.');
    token = json.access_token;
    expiresAt = Date.now() + Math.max(60, Number(json.expires_in) || 3600) * 1000 - 30000;
  };
  return {
    refresh,
    headers: async () => {
      if (!token || Date.now() >= expiresAt) await refresh();
      return { authorization: `Bearer ${token}` };
    },
  };
}

const odataString = (s) => `'${String(s).replace(/'/g, "''")}'`;

function resoProvider(cfg, board, httpOpts = {}) {
  const preset = PRESETS[cfg.provider];
  const merged = { ...preset, ...Object.fromEntries(Object.entries(cfg).filter(([, v]) => v !== undefined && v !== '')) };
  merged.tokenUrl = cfg.tokenUrl || preset.tokenUrl;
  merged.scope = cfg.scope || preset.scope;
  const base = String(cfg.baseUrl || preset.baseUrl(cfg) || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    throw new MlsSchemaError(`No API address for provider "${cfg.provider}" (set MLS_BASE_URL${cfg.provider === 'bridge' ? ' or MLS_DATASET' : ''}).`);
  }
  const auth = makeAuth(merged, httpOpts);
  const res = board.resources;
  const tsField = board.timestampField;
  const keyField = board.keyField;
  const get = (url) => request(url, { ...httpOpts, auth });
  const absolute = (link) => new URL(link, base + '/').toString();

  function readPage(json, what) {
    if (!json || !Array.isArray(json.value)) throw new MlsSchemaError(`${what}: the response has no "value" list (the feed's format changed?)`);
    return json.value;
  }

  return {
    name: cfg.provider,
    async *properties({ since = null, pageSize = board.pageSize || 200 } = {}) {
      const params = new URLSearchParams();
      if (since && since.ts) params.set('$filter', `${tsField} ge ${since.ts}`);
      params.set('$orderby', `${tsField} asc,${keyField} asc`);
      params.set('$top', String(pageSize));
      if (board.expandMedia) params.set('$expand', res.media);
      let url = `${base}/${res.property}?${params.toString().replace(/\+/g, '%20')}`;
      let skip = 0;
      for (let pages = 0; url && pages < 100000; pages++) {
        const json = await get(url);
        const rows = readPage(json, res.property);
        if (rows.length) yield rows;
        const next = json['@odata.nextLink'] || json['odata.nextLink'];
        if (next) url = absolute(next);
        else if (rows.length === pageSize) {
          // Servers without server-side paging links: page with $skip.
          skip += pageSize;
          const p = new URLSearchParams(params);
          p.set('$skip', String(skip));
          url = `${base}/${res.property}?${p.toString().replace(/\+/g, '%20')}`;
        } else url = null;
      }
    },
    async media(listingKey) {
      const p = new URLSearchParams({ $filter: `ResourceRecordKey eq ${odataString(listingKey)}`, $orderby: `${board.media.order} asc` });
      return readPage(await get(`${base}/${res.media}?${p.toString().replace(/\+/g, '%20')}`), res.media);
    },
    async openHouses(listingKeys) {
      const out = [];
      for (let i = 0; i < listingKeys.length; i += 20) {
        const chunk = listingKeys.slice(i, i + 20).map((k) => `${board.openHouse.listingKey} eq ${odataString(k)}`).join(' or ');
        const p = new URLSearchParams({ $filter: chunk, $top: '1000' });
        out.push(...readPage(await get(`${base}/${res.openHouse}?${p.toString().replace(/\+/g, '%20')}`), res.openHouse));
      }
      return out;
    },
    fetchPhoto: (url) => request(url, { ...httpOpts, auth: sameOrigin(url, base) ? auth : null, accept: 'image/*', raw: true, maxAttempts: 3 }),
  };
}

// Only send our credentials to the feed's own host, never to photo CDNs.
function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

/** Reads recorded RESO responses from a JSON file. For demos and local development. */
function fileProvider(cfg, board) {
  if (!cfg.file || !fs.existsSync(cfg.file)) throw new MlsSchemaError('MLS_FILE must point to a JSON file of RESO records ({ "value": [...] }).');
  const load = () => {
    const json = JSON.parse(fs.readFileSync(cfg.file, 'utf8'));
    if (!Array.isArray(json.value)) throw new MlsSchemaError('MLS_FILE has no "value" list.');
    return json;
  };
  const ts = board.timestampField;
  const key = board.keyField;
  return {
    name: 'file',
    async *properties({ since = null, pageSize = 200 } = {}) {
      const rows = load().value
        .filter((r) => !since || !since.ts || String(r[ts]) >= since.ts)
        .sort((a, b) => String(a[ts]).localeCompare(String(b[ts])) || String(a[key]).localeCompare(String(b[key])));
      for (let i = 0; i < rows.length; i += pageSize) yield rows.slice(i, i + pageSize);
    },
    async media(listingKey) { return (load().media || []).filter((m) => m.ResourceRecordKey === listingKey); },
    async openHouses(keys) { return (load().openHouses || []).filter((o) => keys.includes(o[board.openHouse.listingKey])); },
    fetchPhoto: (url) => request(url, { accept: 'image/*', raw: true, maxAttempts: 2 }),
  };
}

function createProvider(cfg, board, httpOpts) {
  if (cfg.provider === 'rets') {
    throw new MlsSchemaError('RETS is retired by RESO and not supported. Ask your MLS for RESO Web API access (or use Bridge, Trestle or Spark), then set MLS_PROVIDER=reso.');
  }
  if (cfg.provider === 'file') return fileProvider(cfg, board);
  if (!PRESETS[cfg.provider]) throw new MlsSchemaError(`Unknown MLS provider "${cfg.provider}". Use one of: ${PROVIDERS.join(', ')}.`);
  return resoProvider(cfg, board, httpOpts);
}

module.exports = { createProvider, PROVIDERS, PRESETS };
