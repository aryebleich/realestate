'use strict';
// Workspace navigation: 11 sections, favorites, quick create, search and the
// role view switcher. It only arranges links the person already has (hub pages
// from hubsFor, record lists they can open, MLS pages): access is enforced by
// the pages themselves, never here.

const { db } = require('../db');

/** Section key, label, icon, and the pages (hub hrefs or resource names) it holds, in order. */
const SECTIONS = [
  ['home', 'Home', 'gauge', ['/app', '/app/notifications', '/app/approvals', '/app/portal']],
  ['properties', 'Properties', 'building', ['properties', 'buildings', 'units', 'floor_plans', 'assets', 'owners']],
  ['leasing', 'Leasing', 'file', ['/app/leasing', 'prospects', 'applications', 'leases']],
  ['tenants', 'Tenants', 'users', ['residents', 'insurance_policies']],
  ['maintenance', 'Maintenance', 'wrench', ['/app/maintenance', 'work_orders', 'vendors', 'bids', 'pm_schedules', 'inspections', 'turn_tasks']],
  ['accounting', 'Accounting', 'dollar', ['/app/accounting', '/app/collections', 'payments', 'charges', 'bills', 'bank_accounts', 'budgets', '/app/accounting/chart', 'gl_accounts', 'projects', '/app/accounting/statements', '/app/accounting/owner-statement']],
  ['compliance', 'Compliance', 'shield', ['/app/insurance', '/app/violations', '/app/violations/rules', 'jurisdiction_rules']],
  ['marketing', 'Marketing', 'spark', ['/app/marketing', '/app/mls/listings', '/app/mls']],
  ['reports', 'Reports', 'chart', ['/app/dashboard', '/app/reports', '/app/insights', '/app/mls/market']],
  ['communication', 'Communication', 'mail', ['/app/messages', 'announcements', 'tasks']],
  ['settings', 'Settings', 'lock', ['/app/settings/team', '/app/settings/custom-fields', '/app/integrations', 'workflow_rules']],
];

/** Records offered in "+ New", in order, with a short label. */
const QUICK_CREATE = [
  ['properties', 'Property'], ['units', 'Unit'], ['leases', 'Lease'], ['residents', 'Resident'], ['prospects', 'Prospect'],
  ['work_orders', 'Work order'], ['vendors', 'Vendor'], ['payments', 'Payment'], ['charges', 'Charge'], ['bills', 'Bill'],
  ['inspections', 'Inspection'], ['tasks', 'Task'], ['announcements', 'Announcement'], ['insurance_policies', 'Renters insurance'], ['bids', 'Bid'],
];

/** The views a person can switch between: only roles they hold. */
const VIEWS = [
  ['manage', 'Management'], ['owner', 'Owner'], ['resident', 'Tenant'], ['vendor', 'Vendor'],
];
/** The view the person chose, if they still hold that role (else none: everything shows). */
function currentView(ax) {
  const v = db.prepare('SELECT workspace_view FROM user_prefs WHERE user_id = ?').get(ax.userId)?.workspace_view || null;
  const views = viewsFor(ax);
  return views.length > 1 && views.some(([k]) => k === v) ? v : null;
}
function setView(ax, v) {
  if (v === 'all') { db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(ax.userId); return; }
  if (!viewsFor(ax).some(([k]) => k === v)) throw Object.assign(new Error('Choose one of your roles.'), { status: 400 });
  db.prepare(`INSERT INTO user_prefs (user_id, workspace_view) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET workspace_view = excluded.workspace_view, updated_at = datetime('now')`).run(ax.userId, v);
}
const viewsFor = (ax) => VIEWS.filter(([k]) => (k === 'manage' ? ax.isAdmin || ax.roles.has('property_manager') : ax.roles.has(k)));

/** Which sections each non-management view keeps (management keeps all). */
const VIEW_SECTIONS = {
  owner: ['home', 'properties', 'accounting', 'reports', 'communication'],
  resident: ['home', 'maintenance', 'accounting', 'tenants', 'communication'],
  vendor: ['home', 'maintenance', 'accounting', 'communication'],
};

/**
 * Builds the sidebar. hubs: [[href, label]] from hubsFor; resources: visible
 * record lists [name, label]; mls: { staff, market }. Every hub and record list
 * lands in exactly one section, so nothing that was reachable disappears.
 */
/** Clearer names for hub pages inside their own section. */
const HUB_LABELS = { '/app/leasing': 'Leasing pipeline', '/app/maintenance': 'Maintenance board', '/app/accounting': 'Accounting home', '/app/marketing': 'Marketing home' };

function build({ hubs = [], resources = [], mls = {}, view = null, path = '' }) {
  const hubMap = new Map(hubs.map(([h, l]) => [h, HUB_LABELS[h] || l]));
  hubMap.set('/app', 'Dashboard');
  if (mls.staff) { hubMap.set('/app/mls/listings', 'MLS listings'); hubMap.set('/app/mls', 'MLS sync health'); }
  if (mls.market) hubMap.set('/app/mls/market', 'Market analytics');
  const resMap = new Map(resources);
  const placed = new Set();
  // Next to the chart of accounts page, the plain record list of accounts is named for what it is.
  if (hubMap.has('/app/accounting/chart') && resMap.has('gl_accounts')) resMap.set('gl_accounts', 'Account list');
  const sections = SECTIONS.map(([key, label, icon, entries]) => {
    const items = [];
    for (const e of entries) {
      if (e.startsWith('/app')) {
        if (hubMap.has(e)) { items.push({ href: e, label: hubMap.get(e) }); placed.add(e); }
      } else if (resMap.has(e)) { items.push({ href: `/app/${e}`, label: resMap.get(e) }); placed.add(e); }
    }
    return { key, label, icon, items };
  });
  // Anything not listed above still gets a home (new hubs or record types added later).
  const home = sections[0];
  for (const [h, l] of hubMap) if (!placed.has(h)) home.items.push({ href: h, label: l });
  for (const [n, l] of resMap) if (!placed.has(n)) home.items.push({ href: `/app/${n}`, label: l });
  const keep = view && VIEW_SECTIONS[view] ? VIEW_SECTIONS[view] : null;
  const out = sections.filter((s) => s.items.length && (!keep || keep.includes(s.key)));
  for (const s of out) {
    for (const it of s.items) it.active = isActive(it.href, path);
    s.open = s.items.some((it) => it.active);
  }
  return out;
}

/** The most specific link wins: /app/accounting/statements over /app/accounting. */
function isActive(href, path) {
  if (href === '/app') return path === '/app' || path === '/app/';
  return path === href || path.startsWith(`${href}/`);
}
/** Marks only the longest matching link in the whole nav active. */
function settleActive(sections, path) {
  let best = null;
  for (const s of sections) for (const it of s.items) if (isActive(it.href, path) && (!best || it.href.length > best.href.length)) best = it;
  for (const s of sections) {
    for (const it of s.items) it.active = it === best;
    s.open = s.items.some((it) => it.active);
  }
  return sections;
}

// ---------- Favorites ----------

const MAX_FAVORITES = 20;
const SAFE_HREF = /^\/app(\/[A-Za-z0-9_\-./%]*)?(\?[A-Za-z0-9_\-.=&%+]*)?$/;
const cleanHref = (h) => {
  const s = String(h || '').trim().slice(0, 300);
  if (!SAFE_HREF.test(s) || s.includes('..') || s.includes('//')) return null;
  return s;
};
const favorites = (userId) => db.prepare('SELECT id, href, label FROM user_favorites WHERE user_id = ? ORDER BY id').all(userId);
const isFavorite = (userId, href) => Boolean(db.prepare('SELECT 1 FROM user_favorites WHERE user_id = ? AND href = ?').get(userId, href));

/** Adds the page, or removes it if already pinned. Returns true when it is now a favorite. */
function toggleFavorite(userId, href, label) {
  const h = cleanHref(href);
  if (!h) throw Object.assign(new Error('That page cannot be added to favorites.'), { status: 400 });
  if (isFavorite(userId, h)) { db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND href = ?').run(userId, h); return false; }
  if (favorites(userId).length >= MAX_FAVORITES) throw Object.assign(new Error(`You can pin up to ${MAX_FAVORITES} pages. Remove one first.`), { status: 400 });
  const l = String(label || '').replace(/\s+/g, ' ').trim().slice(0, 80) || h;
  db.prepare('INSERT INTO user_favorites (user_id, href, label) VALUES (?, ?, ?)').run(userId, h, l);
  return true;
}
function renameFavorite(userId, id, label) {
  const l = String(label || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!l) throw Object.assign(new Error('Enter a name.'), { status: 400 });
  db.prepare('UPDATE user_favorites SET label = ? WHERE user_id = ? AND id = ?').run(l, userId, id);
}
const removeFavorite = (userId, id) => db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND id = ?').run(userId, id);

module.exports = {
  SECTIONS, QUICK_CREATE, VIEWS, VIEW_SECTIONS, viewsFor, currentView, setView, build, settleActive, isActive,
  MAX_FAVORITES, cleanHref, favorites, isFavorite, toggleFavorite, renameFavorite, removeFavorite,
};
