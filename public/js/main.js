'use strict';
(function () {
  // Mobile menu
  var toggle = document.querySelector('.nav-toggle');
  var links = document.querySelector('.nav-links');
  if (toggle && links) {
    toggle.addEventListener('click', function () {
      var open = links.classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(open));
    });
  }

  // Listing photo gallery
  var main = document.getElementById('gallery-main');
  document.querySelectorAll('.thumb').forEach(function (btn) {
    btn.addEventListener('click', function () {
      main.src = btn.dataset.src;
      document.querySelectorAll('.thumb').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
    });
  });

  // Progress meters (widths set here because inline styles are blocked by CSP)
  document.querySelectorAll('.meter-fill[data-pct], .mbar[data-pct]').forEach(function (el) {
    var pct = Math.max(0, Math.min(100, Number(el.dataset.pct) || 0));
    requestAnimationFrame(function () { el.style.width = pct + '%'; });
  });

  // Selects that save on change
  document.querySelectorAll('select.autosubmit').forEach(function (sel) {
    sel.addEventListener('change', function () { sel.form.submit(); });
  });

  // Report writer: show the columns of the chosen dataset
  var ds = document.getElementById('ds');
  if (ds) {
    ds.addEventListener('change', function () {
      document.querySelectorAll('.ds-cols').forEach(function (fs) { var on = fs.dataset.ds === ds.value; fs.hidden = !on; fs.disabled = !on; });
    });
  }

  // Calendar: mark today by the device's own date (the server's clock is not the person's).
  var cal = document.querySelector('[data-cal]');
  if (cal) {
    var n = new Date(), today = n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0');
    document.querySelectorAll('[data-date="' + today + '"]').forEach(function (el) { el.classList.add('is-today'); });
    var now = document.querySelector('[data-cal-now]');
    if (now && !new URLSearchParams(location.search).get('month') && today.slice(0, 7) !== cal.dataset.cal) {
      location.replace(location.pathname + '?' + new URLSearchParams(Object.assign(Object.fromEntries(new URLSearchParams(location.search)), { month: today.slice(0, 7) })));
    }
  }

  // Dashboard "Next 7 days": the 7 days from the device's today (the server sends a day either side).
  var week = document.querySelector('[data-week]');
  if (week) {
    var d0 = new Date(), iso = function (d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
    var from = iso(d0), d6 = new Date(d0); d6.setDate(d6.getDate() + 6); var to = iso(d6), d1 = new Date(d0); d1.setDate(d1.getDate() + 1); var tomorrow = iso(d1);
    var shown = 0;
    week.querySelectorAll('[data-week-day]').forEach(function (li) {
      var day = li.dataset.weekDay, on = day >= from && day <= to && li.dataset.count !== '0';
      li.hidden = !on; if (on) shown += 1;
    });
    week.querySelectorAll('[data-rel-day]').forEach(function (el) {
      var day = el.dataset.relDay;
      el.textContent = day === from ? 'Today · ' : day === tomorrow ? 'Tomorrow · ' : '';
    });
    var empty = week.querySelector('.week-empty'); if (empty) empty.hidden = shown > 0;
  }

  // Copy buttons: <button data-copy="#input-id">. Falls back to selecting the text.
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var input = document.querySelector(btn.dataset.copy);
      if (!input) return;
      input.select();
      var done = function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy'; }, 2000); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(done, function () {});
    });
  });
  document.querySelectorAll('input[data-select-all]').forEach(function (el) {
    el.addEventListener('focus', function () { el.select(); });
  });

  // Confirm before destructive admin actions
  document.querySelectorAll('form.confirm').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (!window.confirm(form.dataset.confirm || 'Are you sure?')) e.preventDefault();
    });
  });

  // Workspace top bar: "/" or Ctrl/Cmd+K focuses search; menus close on Escape or a click outside.
  var q = document.querySelector('[data-hotkey="/"]');
  document.querySelectorAll('.top-view-go').forEach(function (b) { b.hidden = true; });
  document.addEventListener('keydown', function (e) {
    var t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (q && ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)))) { e.preventDefault(); q.focus(); q.select(); }
    if (e.key === 'Escape') document.querySelectorAll('details.top-menu[open]').forEach(function (d) { d.open = false; d.querySelector('summary').focus(); });
  });
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.top-menu[open]').forEach(function (d) { if (!d.contains(e.target)) d.open = false; });
  });
})();
