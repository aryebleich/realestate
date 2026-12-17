'use strict';
// Dashboard choices: each person picks which boxes show and in what order.
// Boxes that do not apply to the person (by role) are never shown, whatever
// is saved; new boxes added later appear in their default place.

const { db } = require('../db');

const BOXES = [
  ['setup', 'Set up your portfolio', 'Steps for a new account, until they are done'],
  ['week', 'Next 7 days', 'The coming week from your calendar'],
  ['figures', 'Portfolio figures', 'Occupancy, rent, past due, net operating income and the property list'],
  ['attention', 'Needs attention', 'Flagged items across your properties'],
  ['ending', 'Leases ending soon', 'Leases that end in the next 60 days'],
  ['work', 'Recent work orders', 'The latest repair requests'],
  ['payments', 'Recent payments', 'The latest payments received'],
];
const KEYS = BOXES.map(([k]) => k);
const HALF = ['attention', 'ending', 'work', 'payments']; // shown two to a row on wide screens
const LABEL = Object.fromEntries(BOXES.map(([k, l, h]) => [k, { label: l, hint: h }]));

/** Boxes that apply to this person's dashboard data. */
function available(home, cc) {
  return KEYS.filter((k) => ({
    setup: Boolean(home.setup), week: Boolean(home.week), figures: true,
    attention: home.canReport && !cc, ending: home.canReport && !cc, work: true, payments: true,
  })[k]);
}

/** Saved choices: { order: [keys], hidden: [keys] } (unknown keys dropped). */
function get(userId) {
  const raw = db.prepare('SELECT dashboard_json FROM user_prefs WHERE user_id = ?').get(userId)?.dashboard_json;
  let v = {};
  try { v = raw ? JSON.parse(raw) : {}; } catch { v = {}; }
  const clean = (a) => (Array.isArray(a) ? [...new Set(a.filter((k) => KEYS.includes(k)))] : []);
  const order = clean(v.order);
  // Boxes added after the choices were saved go after the box that comes before them by default.
  KEYS.forEach((k, i) => {
    if (order.includes(k)) return;
    const prev = KEYS.slice(0, i).reverse().find((x) => order.includes(x));
    order.splice(prev ? order.indexOf(prev) + 1 : 0, 0, k);
  });
  return { order, hidden: clean(v.hidden), saved: Boolean(raw) };
}

function save(userId, { order, hidden }) {
  const json = JSON.stringify({ order: order.filter((k) => KEYS.includes(k)), hidden: hidden.filter((k) => KEYS.includes(k)) });
  db.prepare(`INSERT INTO user_prefs (user_id, dashboard_json) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET dashboard_json = excluded.dashboard_json, updated_at = datetime('now')`).run(userId, json);
}

function reset(userId) {
  db.prepare("UPDATE user_prefs SET dashboard_json = NULL, updated_at = datetime('now') WHERE user_id = ?").run(userId);
}

/** The boxes to draw, in order: the person's choices limited to what applies. */
function layout(userId, home, cc) {
  const can = available(home, cc);
  const p = get(userId);
  return { order: p.order.filter((k) => can.includes(k) && !p.hidden.includes(k)), half: HALF };
}

/** Moves one box up or down among the boxes that apply; returns the new order. */
function move(order, key, dir, can) {
  const vis = order.filter((k) => can.includes(k));
  const i = vis.indexOf(key); const j = dir === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= vis.length) return order;
  [vis[i], vis[j]] = [vis[j], vis[i]];
  // Put the boxes that apply back in their new order; others keep their slots.
  let n = 0;
  return order.map((k) => (can.includes(k) ? vis[n++] : k));
}

module.exports = { BOXES, KEYS, HALF, LABEL, available, get, save, reset, layout, move };
