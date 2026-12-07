// Listing-page lead chat. Starts a session on first use; the token lives only in memory.
(function () {
  'use strict';
  var box = document.getElementById('chat');
  if (!box || !window.fetch) return;
  box.hidden = false;
  var log = box.querySelector('.chat-log');
  var form = box.querySelector('.chat-form');
  var input = form.querySelector('input');
  var button = form.querySelector('button');
  var token = null;
  function add(role, text) {
    var li = document.createElement('li');
    li.className = role === 'visitor' ? 'mine' : '';
    var body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    li.appendChild(body);
    log.appendChild(li);
    log.scrollTop = log.scrollHeight;
  }
  function post(url, data) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong.'); return j; }); });
  }
  function start() {
    if (token) return Promise.resolve();
    return post('/chat/start', { listing_id: Number(box.dataset.listing) }).then(function (j) { token = j.token; add('assistant', j.greeting); });
  }
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    button.disabled = true;
    start().then(function () {
      add('visitor', text);
      input.value = '';
      return post('/chat/' + encodeURIComponent(token), { message: text });
    }).then(function (j) {
      add('assistant', j.reply);
      if (j.ended) { input.disabled = true; button.disabled = true; }
    }).catch(function (err) { add('assistant', err.message); })
      .then(function () { if (!input.disabled) button.disabled = false; input.focus(); });
  });
})();
