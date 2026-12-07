'use strict';
// Address search for placing a listing's map pin (staff only, one click at a time).
// Uses OpenStreetMap's Nominatim, whose policy allows light use: at most one
// request per second and a User-Agent that names the site. GEOCODER_URL=off
// turns it off; staff can still click the map to place the pin.

const DEFAULT_URL = 'https://nominatim.openstreetmap.org/search';
let last = 0;
const cache = new Map();

class GeocodeError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function geocode(q, { url = DEFAULT_URL, userAgent = 'real-estate-site', fetchImpl = fetch, now = Date.now } = {}) {
  q = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!q) throw new GeocodeError('Enter an address.', 400);
  if (url === 'off') throw new GeocodeError('Address search is turned off. Click the map to place the pin.', 503);
  if (cache.has(q)) return cache.get(q);
  if (now() - last < 1100) throw new GeocodeError('Please wait a second and try again.', 429);
  last = now();
  const u = new URL(url);
  u.search = new URLSearchParams({ q, format: 'jsonv2', limit: '1', addressdetails: '0' }).toString();
  let res;
  try {
    res = await fetchImpl(u, { headers: { 'User-Agent': userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  } catch {
    throw new GeocodeError('Address search is unavailable right now. Click the map to place the pin.', 502);
  }
  if (!res.ok) throw new GeocodeError('Address search is unavailable right now. Click the map to place the pin.', 502);
  const [hit] = await res.json();
  const lat = parseFloat(hit?.lat), lng = parseFloat(hit?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new GeocodeError('Address not found. Click the map to place the pin.', 404);
  const out = { lat, lng, label: String(hit.display_name || q).slice(0, 200) };
  if (cache.size > 500) cache.clear();
  cache.set(q, out);
  return out;
}

module.exports = { geocode, GeocodeError, _reset: () => { last = 0; cache.clear(); } };
