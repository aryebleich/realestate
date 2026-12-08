// Sign-in, sign-up and reset forms: show/hide password, Caps Lock hint,
// password strength meter and a busy state that blocks double submits.
// Everything here is an enhancement; the forms work without JavaScript.
(function () {
  'use strict';
  document.querySelectorAll('[data-pw-toggle]').forEach(function (btn) {
    var input = document.getElementById(btn.getAttribute('data-pw-toggle'));
    if (!input) return;
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.classList.toggle('on', show);
      input.focus();
    });
  });

  document.querySelectorAll('[data-caps-for]').forEach(function (hint) {
    var input = document.getElementById(hint.getAttribute('data-caps-for'));
    if (!input) return;
    var check = function (e) { if (e.getModifierState) hint.hidden = !e.getModifierState('CapsLock'); };
    input.addEventListener('keydown', check);
    input.addEventListener('keyup', check);
    input.addEventListener('blur', function () { hint.hidden = true; });
  });

  // A rough guide only: the server applies the real rules.
  function score(pw, min) {
    if (!pw) return 0;
    if (pw.length < min) return 1;
    var kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(function (r) { return r.test(pw); }).length;
    var s = 2;
    if (pw.length >= min + 4 || (pw.length >= min && kinds >= 3)) s = 3;
    if (pw.length >= min + 8 || (pw.length >= min + 4 && kinds >= 3)) s = 4;
    if (/^(.)\1+$/.test(pw) || /^(?:0123|1234|abcd|qwer|pass)/i.test(pw)) s = Math.min(s, 1);
    return s;
  }
  var LABELS = ['', 'Too short or too simple', 'Okay', 'Good', 'Strong'];
  document.querySelectorAll('[data-meter-for]').forEach(function (meter) {
    var input = document.getElementById(meter.getAttribute('data-meter-for'));
    if (!input) return;
    var min = Number(input.getAttribute('data-strength')) || 10;
    var label = meter.querySelector('.pw-label');
    input.addEventListener('input', function () {
      var s = score(input.value, min);
      meter.hidden = !input.value;
      meter.setAttribute('data-score', String(s));
      label.textContent = LABELS[s];
    });
  });

  // Homepage card: switch between "Sign in" and "Create account" without reloading.
  var card = document.querySelector('[data-auth-card]');
  if (card) {
    var show = function (tab, focus) {
      card.querySelectorAll('[data-auth-panel]').forEach(function (p) { p.hidden = p.getAttribute('data-auth-panel') !== tab; });
      card.querySelectorAll('.auth-tabs [data-auth-tab]').forEach(function (a) {
        var on = a.getAttribute('data-auth-tab') === tab;
        a.classList.toggle('on', on);
        if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      });
      if (focus) {
        var first = card.querySelector('[data-auth-panel="' + tab + '"] input:not([type=hidden]):not([tabindex="-1"])');
        if (first) first.focus({ preventScroll: true });
      }
    };
    document.querySelectorAll('[data-auth-tab]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
        e.preventDefault();
        var tab = a.getAttribute('data-auth-tab');
        show(tab, !card.contains(a));
        if (!card.contains(a)) card.scrollIntoView({ block: 'center' });
        if (window.history && history.replaceState) history.replaceState(null, '', a.getAttribute('href'));
      });
    });
  }

  document.querySelectorAll('form.auth-form').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (form.dataset.busy === '1') { e.preventDefault(); return; }
      if (typeof form.checkValidity === 'function' && !form.checkValidity()) return;
      form.dataset.busy = '1';
      var btn = form.querySelector('button[type=submit]');
      if (btn) { btn.dataset.label = btn.dataset.label || btn.textContent; btn.classList.add('is-busy'); btn.setAttribute('aria-busy', 'true'); btn.textContent = form.getAttribute('data-busy-label') || 'Working…'; }
      // If the person comes back (bfcache), let them submit again.
      window.addEventListener('pageshow', function () { form.dataset.busy = ''; if (btn) { btn.classList.remove('is-busy'); btn.removeAttribute('aria-busy'); btn.textContent = btn.dataset.label; } }, { once: true });
    });
  });
})();
