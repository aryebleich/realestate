// Satellite maps (Leaflet). Markup:
//   <div class="sat-map" data-points='[{"lat":..,"lng":..,"label":"..","sub":"..","href":".."}]'></div>
//   <div class="sat-map" data-picker data-lat="#latitude" data-lng="#longitude" data-geocode="/dashboard/geocode"></div>
// No inline scripts or styles, so it works under the site's Content-Security-Policy.
(function () {
  'use strict';
  if (!window.L) return;
  var L = window.L;

  function layers() {
    var esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
    var satellite = L.layerGroup([
      L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxNativeZoom: 19, maxZoom: 21,
        attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community',
      }),
      // Street names and places drawn over the photo.
      L.tileLayer(esri + 'Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 19, maxZoom: 21, opacity: 0.8 }),
      L.tileLayer(esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 19, maxZoom: 21 }),
    ]);
    var satelliteOnly = L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxNativeZoom: 19, maxZoom: 21,
      attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    });
    var streets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
    return { 'Satellite': satellite, 'Satellite (no labels)': satelliteOnly, 'Streets': streets };
  }

  function pin(extra) {
    return L.divIcon({ className: 'map-pin' + (extra ? ' ' + extra : ''), html: '<span></span>', iconSize: [26, 34], iconAnchor: [13, 34], popupAnchor: [0, -30] });
  }

  function popup(p) {
    var box = document.createElement('div');
    box.className = 'map-popup';
    var title = document.createElement(p.href ? 'a' : 'strong');
    if (p.href) title.href = p.href;
    title.textContent = p.label || '';
    box.appendChild(title);
    if (p.sub) { var sub = document.createElement('div'); sub.textContent = p.sub; box.appendChild(sub); }
    return box;
  }

  function create(el) {
    var base = layers();
    var map = L.map(el, { scrollWheelZoom: false, layers: [base['Satellite']], zoomControl: true });
    L.control.layers(base, null, { position: 'topright' }).addTo(map);
    L.control.scale({ imperial: true, metric: true }).addTo(map);
    // Wheel zoom only after the map is clicked, so the page still scrolls.
    map.on('click', function () { map.scrollWheelZoom.enable(); });
    map.on('mouseout', function () { map.scrollWheelZoom.disable(); });
    addFullscreen(map, el);
    return map;
  }

  function addFullscreen(map, el) {
    var Ctl = L.Control.extend({
      options: { position: 'topleft' },
      onAdd: function () {
        var b = L.DomUtil.create('button', 'map-btn');
        b.type = 'button'; b.title = 'Full screen'; b.setAttribute('aria-label', 'Full screen'); b.textContent = '⤢';
        L.DomEvent.on(b, 'click', function (e) {
          L.DomEvent.stop(e);
          el.classList.toggle('sat-map-full');
          document.body.classList.toggle('map-open', el.classList.contains('sat-map-full'));
          setTimeout(function () { map.invalidateSize(); }, 50);
        });
        return b;
      },
    });
    map.addControl(new Ctl());
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && el.classList.contains('sat-map-full')) {
        el.classList.remove('sat-map-full'); document.body.classList.remove('map-open'); map.invalidateSize();
      }
    });
  }

  function showPoints(el) {
    var points;
    try { points = JSON.parse(el.getAttribute('data-points') || '[]'); } catch (e) { points = []; }
    points = points.filter(function (p) { return isFinite(p.lat) && isFinite(p.lng); });
    if (!points.length) { el.hidden = true; return; }
    var map = create(el);
    var bounds = [];
    points.forEach(function (p) {
      var m = L.marker([p.lat, p.lng], { icon: pin(p.kind), title: p.label || '' }).addTo(map);
      if (p.label) m.bindPopup(popup(p));
      bounds.push([p.lat, p.lng]);
    });
    if (bounds.length === 1) map.setView(bounds[0], Number(el.getAttribute('data-zoom')) || 19);
    else map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17 });
  }

  function picker(el) {
    var latIn = document.querySelector(el.getAttribute('data-lat'));
    var lngIn = document.querySelector(el.getAttribute('data-lng'));
    var status = el.parentNode.querySelector('.map-status');
    var map = create(el);
    var marker = null;
    function say(t) { if (status) status.textContent = t || ''; }
    function place(lat, lng, zoom) {
      if (!marker) {
        marker = L.marker([lat, lng], { icon: pin(), draggable: true }).addTo(map);
        marker.on('dragend', function () { var p = marker.getLatLng(); write(p.lat, p.lng); });
      } else marker.setLatLng([lat, lng]);
      if (zoom) map.setView([lat, lng], zoom);
    }
    function write(lat, lng) { latIn.value = lat.toFixed(6); lngIn.value = lng.toFixed(6); say('Pin placed. Save the listing to keep it.'); }
    var lat = parseFloat(latIn.value), lng = parseFloat(lngIn.value);
    if (isFinite(lat) && isFinite(lng)) place(lat, lng, 19);
    else map.setView([39.5, -98.35], 4);
    map.on('click', function (e) { place(e.latlng.lat, e.latlng.lng); write(e.latlng.lat, e.latlng.lng); });
    function fromInputs() {
      var a = parseFloat(latIn.value), b = parseFloat(lngIn.value);
      if (isFinite(a) && isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180) place(a, b, map.getZoom() < 15 ? 18 : null);
    }
    latIn.addEventListener('change', fromInputs); lngIn.addEventListener('change', fromInputs);

    var find = el.parentNode.querySelector('[data-map-find]');
    var url = el.getAttribute('data-geocode');
    if (find && url) {
      find.addEventListener('click', function () {
        var form = el.closest('form');
        var q = ['address', 'city'].map(function (n) { var i = form.querySelector('[name="' + n + '"]'); return i ? i.value.trim() : ''; })
          .filter(Boolean).join(', ');
        if (!q) { say('Enter the address and city first.'); return; }
        say('Searching…'); find.disabled = true;
        fetch(url + '?q=' + encodeURIComponent(q), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
          .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
          .then(function (res) {
            if (!res.ok) { say(res.j.error || 'Address not found. Click the map to place the pin.'); return; }
            place(res.j.lat, res.j.lng, 19); write(res.j.lat, res.j.lng);
            say('Found: ' + res.j.label + '. Drag the pin if it is not exactly on the building.');
          })
          .catch(function () { say('Search is unavailable. Click the map to place the pin.'); })
          .then(function () { find.disabled = false; });
      });
    }
    var clear = el.parentNode.querySelector('[data-map-clear]');
    if (clear) clear.addEventListener('click', function () {
      latIn.value = ''; lngIn.value = '';
      if (marker) { map.removeLayer(marker); marker = null; }
      say('Pin removed. Save the listing to keep the change.');
    });
  }

  document.querySelectorAll('.sat-map').forEach(function (el) {
    if (el.hasAttribute('data-picker')) picker(el); else showPoints(el);
  });
})();
