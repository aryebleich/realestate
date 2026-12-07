'use strict';
// Live updates for the ROI calculator page (math lives in roi.js).
(function () {
  var form = document.getElementById('roi-form');
  var out = document.getElementById('roi-results');
  if (!form || !out || !window.RoiCalc) return;

  function usd(v) { return (v < 0 ? '-' : '') + '$' + Math.round(Math.abs(v)).toLocaleString('en-US'); }
  var fmt = {
    usd: usd,
    pct: function (v) { return v === null ? '—' : (v * 100).toFixed(1) + '%'; },
    x: function (v) { return v === null ? '—' : v.toFixed(2) + '×'; },
    int: function (v) { return String(v); },
    bool: function (v) { return v ? 'Meets' : 'Below'; },
  };
  function get(obj, path) { return path.split('.').reduce(function (o, k) { return o == null ? o : o[k]; }, obj); }

  function update() {
    var input = {};
    Array.prototype.forEach.call(form.elements, function (el) { if (el.name) input[el.name] = el.value; });
    var r = window.RoiCalc.calculate(input);
    out.querySelectorAll('[data-out]').forEach(function (el) {
      var v = get(r, el.dataset.out);
      el.textContent = (fmt[el.dataset.fmt] || String)(v);
      if (el.dataset.out === 'monthlyCashFlow') { el.classList.toggle('neg', v < 0); el.classList.toggle('pos', v >= 0); }
    });
  }
  form.addEventListener('input', update);
})();
