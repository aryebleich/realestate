// Small line charts for the KPI dashboard. Each <figure class="viz" data-chart='{"series":[…],"labels":[…],"format":"money"}'>
// gets an SVG with recessive grid, 2px lines, direct end labels, a legend, a
// crosshair tooltip (mouse, touch and keyboard), and a data table under it.
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs, parent) => {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  };
  const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  const fmt = (v, f) => (f === 'money' ? usd0.format(v / 100) : String(v));
  const axisFmt = (v, f) => (f === 'money' ? `$${compact.format(v / 100)}` : compact.format(v));
  const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });

  function niceMax(v) {
    if (v <= 0) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    const n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
  }

  function render(fig) {
    let spec;
    try { spec = JSON.parse(fig.dataset.chart); } catch { return; }
    const { labels, series, format } = spec;
    const W = 640, H = 240, m = { t: 12, r: 92, b: 28, l: 56 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const all = series.flatMap((s) => s.values);
    const max = niceMax(Math.max(0, ...all));
    const min = Math.min(0, ...all);
    const lo = min < 0 ? -niceMax(-min) : 0;
    const x = (i) => m.l + (labels.length < 2 ? iw / 2 : (i * iw) / (labels.length - 1));
    const y = (v) => m.t + ih - ((v - lo) / (max - lo)) * ih;

    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz-svg', role: 'img', 'aria-label': fig.dataset.title || 'Chart' });
    const grid = el('g', { class: 'viz-grid' }, svg);
    for (let k = 0; k <= 4; k++) {
      const v = lo + ((max - lo) * k) / 4;
      el('line', { x1: m.l, x2: m.l + iw, y1: y(v), y2: y(v), class: v === 0 ? 'viz-base' : '' }, grid);
      const t = el('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'viz-tick' }, grid);
      t.textContent = axisFmt(v, format);
    }
    labels.forEach((lab, i) => {
      if (labels.length > 8 && i % 2 && i !== labels.length - 1) return;
      const t = el('text', { x: x(i), y: H - 8, 'text-anchor': 'middle', class: 'viz-tick' }, grid);
      t.textContent = monthLabel(lab);
    });
    // Lines and direct labels at the line ends (nudged apart so they never collide).
    const ends = [];
    series.forEach((s, si) => {
      const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
      el('path', { d, class: `viz-line viz-s${si + 1}` }, svg);
      ends.push({ si, y: y(s.values[s.values.length - 1]), name: s.name });
    });
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
    for (const e of ends) {
      const t = el('text', { x: m.l + iw + 8, y: e.y + 4, class: 'viz-label' }, svg);
      t.textContent = e.name;
      el('rect', { x: m.l + iw + 2, y: e.y - 1, width: 4, height: 2, class: `viz-key viz-s${e.si + 1}` }, svg);
    }
    // Hover layer: crosshair, markers, tooltip.
    const cross = el('line', { y1: m.t, y2: m.t + ih, class: 'viz-cross', visibility: 'hidden' }, svg);
    const dots = series.map((s, si) => el('circle', { r: 4.5, class: `viz-dot viz-s${si + 1}`, visibility: 'hidden' }, svg));
    const hit = el('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent', tabindex: '0', 'aria-label': 'Move with arrow keys to read values' }, svg);
    const tip = document.createElement('div');
    tip.className = 'viz-tip';
    tip.hidden = true;
    fig.style.position = 'relative';
    let cur = -1;
    const show = (i) => {
      cur = Math.max(0, Math.min(labels.length - 1, i));
      cross.setAttribute('x1', x(cur)); cross.setAttribute('x2', x(cur)); cross.setAttribute('visibility', 'visible');
      dots.forEach((d, si) => { d.setAttribute('cx', x(cur)); d.setAttribute('cy', y(series[si].values[cur])); d.setAttribute('visibility', 'visible'); });
      tip.innerHTML = '';
      const h = document.createElement('strong');
      h.textContent = new Date(`${labels[cur]}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      tip.appendChild(h);
      series.forEach((s, si) => {
        const row = document.createElement('div');
        const sw = document.createElement('span'); sw.className = `viz-sw viz-s${si + 1}`;
        row.append(sw, `${s.name}: ${fmt(s.values[cur], format)}`);
        tip.appendChild(row);
      });
      tip.hidden = false;
      const box = svg.getBoundingClientRect();
      const px = (x(cur) / W) * box.width;
      tip.style.left = `${Math.min(px + 12, box.width - 180)}px`;
      tip.style.top = '8px';
    };
    const hide = () => { cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); tip.hidden = true; };
    const pick = (clientX) => {
      const box = svg.getBoundingClientRect();
      const sx = ((clientX - box.left) / box.width) * W;
      show(Math.round(((sx - m.l) / iw) * (labels.length - 1)));
    };
    hit.addEventListener('pointermove', (e) => pick(e.clientX));
    hit.addEventListener('pointerdown', (e) => pick(e.clientX));
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('focus', () => show(cur < 0 ? labels.length - 1 : cur));
    hit.addEventListener('blur', hide);
    hit.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { show(cur - 1); e.preventDefault(); }
      if (e.key === 'ArrowRight') { show(cur + 1); e.preventDefault(); }
      if (e.key === 'Escape') hide();
    });
    const legend = document.createElement('div');
    legend.className = 'viz-legend';
    series.forEach((s, si) => {
      const item = document.createElement('span');
      const sw = document.createElement('span'); sw.className = `viz-sw viz-s${si + 1}`;
      item.append(sw, s.name);
      legend.appendChild(item);
    });
    fig.prepend(legend);
    fig.insertBefore(svg, legend.nextSibling);
    fig.appendChild(tip);
  }

  document.querySelectorAll('figure.viz[data-chart]').forEach(render);
})();
