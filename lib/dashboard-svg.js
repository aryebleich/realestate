'use strict';
// Server-drawn SVG for the portfolio command center: a US state tile map, lease
// expirations as stacked bars and receivables aging as bars. Plain SVG with
// classes (colors live in theme.css, light and dark), native <title> tooltips,
// links on map tiles, and no script, so pages stay fast and the CSP holds.
const { STATES } = require('./portfolio');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd0 = (c) => `$${Math.round((c || 0) / 100).toLocaleString('en-US')}`;
const compact = (c) => {
  const v = (c || 0) / 100;
  return v >= 1e6 ? `$${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M` : v >= 1e3 ? `$${Math.round(v / 1e3)}k` : `$${Math.round(v)}`;
};
const monthShort = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });

// Occupancy bins for the map (sequential, one hue): index 1..5.
const BINS = [[0, 85, '< 85%'], [85, 90, '85–90%'], [90, 95, '90–95%'], [95, 98, '95–98%'], [98, 101, '98%+']];
const binOf = (p) => (p === null || p === undefined ? 0 : BINS.findIndex(([lo, hi]) => p >= lo && p < hi) + 1);

/** US tile map: each state a tile, colored by occupancy, linking to that state's view. */
function tileMap(stateRows, { selected = '', hrefFor }) {
  const by = new Map(stateRows.map((s) => [s.code, s]));
  const T = 46, G = 4, S = T + G;
  const parts = [`<svg class="tile-map" viewBox="0 0 ${12 * S} ${8 * S}" role="img" aria-label="Occupancy by state">`];
  for (const [code, name, col, row] of STATES) {
    const s = by.get(code);
    const x = col * S, y = row * S;
    const bin = s ? binOf(s.occupancy_pct) : 0;
    const title = s ? `${name}: ${s.properties} ${s.properties === 1 ? 'property' : 'properties'}, ${s.units} units, ${s.occupancy_pct ?? '—'}% occupied, ${usd0(s.rent_roll_cents)} rent a month${s.past_due_cents ? `, ${usd0(s.past_due_cents)} past due` : ''}` : `${name}: no properties`;
    const tile = `<rect x="${x}" y="${y}" width="${T}" height="${T}" rx="7" class="tile tile-b${bin}${code === selected ? ' tile-on' : ''}"/>`
      + `<text x="${x + T / 2}" y="${y + (s ? 20 : 28)}" class="tile-code tile-t${bin}">${code}</text>`
      + (s ? `<text x="${x + T / 2}" y="${y + 35}" class="tile-val tile-t${bin}">${s.occupancy_pct === null ? '—' : `${Math.round(s.occupancy_pct)}%`}</text>` : '');
    parts.push(s ? `<a href="${esc(hrefFor(code))}" aria-label="${esc(title)}"><title>${esc(title)}</title>${tile}</a>` : `<g><title>${esc(title)}</title>${tile}</g>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
const mapLegend = () => BINS.map(([, , label], i) => `<span class="legend-item"><span class="legend-swatch tile-b${i + 1}" aria-hidden="true"></span>${label}</span>`).join('');

/** Lease expirations: stacked bars by month (residential below, commercial above). */
function expirationBars(rows) {
  const W = 640, H = 220, m = { t: 22, r: 8, b: 26, l: 8 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = Math.max(1, ...rows.map((r) => r.residential + r.commercial));
  const bw = iw / rows.length;
  const barW = Math.min(30, bw * 0.6);
  const h = (v) => (v / max) * ih;
  const out = [`<svg class="bar-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Leases ending by month, next 12 months">`];
  out.push(`<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}" class="viz-base"/>`);
  rows.forEach((r, i) => {
    const cx = m.l + bw * i + bw / 2;
    const x = cx - barW / 2;
    const base = m.t + ih;
    const total = r.residential + r.commercial;
    const tip = `${monthShort(r.month)} ${r.month.slice(0, 4)}: ${total} ${total === 1 ? 'lease' : 'leases'} ending (${r.residential} residential, ${r.commercial} commercial${r.commercial_sqft ? `, ${r.commercial_sqft.toLocaleString('en-US')} sq ft` : ''}), ${usd0(r.rent_cents)} rent a month`;
    out.push(`<g><title>${esc(tip)}</title><rect x="${cx - bw / 2}" y="${m.t}" width="${bw}" height="${ih}" class="viz-hit"/>`);
    let top = base;
    const segs = [['residential', 'ser-res'], ['commercial', 'ser-com']].filter(([k]) => r[k] > 0);
    segs.forEach(([k, cls], si) => {
      const hh = h(r[k]);
      const y = top - hh;
      const gap = si > 0 ? 2 : 0; // surface gap between stacked fills
      const last = si === segs.length - 1;
      const rr = Math.min(4, hh / 2, barW / 2);
      const y2 = top - gap;
      out.push(last && hh > 4
        ? `<path d="M${x},${y2} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + barW - rr} Q${x + barW},${y} ${x + barW},${y + rr} V${y2} Z" class="${cls}"/>`
        : `<rect x="${x}" y="${y}" width="${barW}" height="${Math.max(0, hh - gap)}" class="${cls}"/>`);
      top = y;
    });
    if (total) out.push(`<text x="${cx}" y="${top - 6}" class="viz-label">${total}</text>`);
    out.push(`<text x="${cx}" y="${H - 8}" class="viz-axis">${monthShort(r.month)}</text></g>`);
  });
  out.push('</svg>');
  return out.join('');
}

/** Receivables aging: one bar per bucket, amounts labeled. */
function agingBars(aging) {
  const rows = [['1–30 days', aging.d30], ['31–60 days', aging.d60], ['61–90 days', aging.d90], ['90+ days', aging.over90]];
  const W = 420, rowH = 34, H = rows.length * rowH + 4, l = 92, r = 74;
  const max = Math.max(1, ...rows.map((x) => x[1]));
  const out = [`<svg class="bar-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Past-due balances by age">`];
  rows.forEach(([label, v], i) => {
    const y = i * rowH + 6;
    const w = v ? Math.max(4, ((W - l - r) * v) / max) : 0;
    out.push(`<g><title>${esc(`${label}: ${usd0(v)}`)}</title><text x="${l - 10}" y="${y + 15}" class="viz-axis viz-left">${label}</text>`
      + (w ? `<path d="M${l},${y} H${l + w - 4} Q${l + w},${y} ${l + w},${y + 4} V${y + 18} Q${l + w},${y + 22} ${l + w - 4},${y + 22} H${l} Z" class="ser-one"/>` : `<line x1="${l}" x2="${l}" y1="${y}" y2="${y + 22}" class="viz-base"/>`)
      + `<text x="${l + w + 8}" y="${y + 15}" class="viz-label viz-left-start">${compact(v)}</text></g>`);
  });
  out.push('</svg>');
  return out.join('');
}

module.exports = { tileMap, mapLegend, expirationBars, agingBars, BINS, binOf, usd0, compact, monthShort };
