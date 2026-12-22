'use strict';
// Workspace navigation: 11 sections, favorites, quick create, search and the
// role view switcher. It only arranges links the person already has (hub pages
// from hubsFor, record lists they can open, MLS pages): access is enforced by
// the pages themselves, never here.

const { db } = require('../db');

/** Section key, label, icon, and the pages (hub hrefs or resource names) it holds, in order. */
const SECTIONS = [
  ['home', 'Home', 'gauge', ['/app', '/app/calendar', 'my_events', '/app/notifications', '/app/approvals', '/app/portal']],
  ['properties', 'Properties', 'building', ['properties', 'buildings', 'units', 'floor_plans', 'assets', 'owners', 'loans', 'property_taxes', 'property_policies']],
  ['leasing', 'Finding tenants', 'file', ['/app/leasing', 'prospects', 'applications', 'leases', 'lease_renewals']],
  ['tenants', 'Tenants', 'users', ['residents', 'insurance_policies', 'move_out_notices', 'deposit_statements']],
  ['maintenance', 'Repairs & upkeep', 'wrench', ['/app/maintenance', '/app/maintenance/sla', 'work_orders', 'vendors', 'bids', 'pm_schedules', 'inspections', 'turn_tasks']],
  ['accounting', 'Money', 'dollar', ['/app/accounting', '/app/collections', '/app/autopay', 'payments', 'charges', 'bills', 'bank_accounts', 'budgets', '/app/accounting/chart', 'gl_accounts', 'projects', '/app/accounting/recurring', '/app/accounting/statements', '/app/accounting/books', '/app/accounting/owner-statement']],
  ['compliance', 'Rules & insurance', 'shield', ['/app/insurance', '/app/violations', '/app/violations/rules', 'jurisdiction_rules']],
  ['marketing', 'Advertising', 'spark', ['/app/marketing', '/app/mls/listings', '/app/mls']],
  ['reports', 'Reports', 'chart', ['/app/dashboard', '/app/reports', '/app/insights', '/app/mls/market']],
  ['communication', 'Messages', 'mail', ['/app/messages', 'announcements', 'tasks']],
  ['settings', 'Settings', 'lock', ['/app/settings/team', '/app/settings/history', '/app/settings/backups', '/app/settings/custom-fields', '/app/integrations', 'workflow_rules']],
];

/** One line under each section name on the Menu page: what lives there. */
const SECTION_HINTS = {
  home: 'Your dashboard, alerts and things waiting for your OK',
  properties: 'Buildings, units and who owns them',
  leasing: 'People interested in renting, applications and lease contracts',
  tenants: 'The people renting from you',
  maintenance: 'Repair requests, contractors and inspections',
  accounting: 'Rent, payments, bills, late rent and financial reports',
  compliance: 'Insurance certificates, HOA rules and local rent laws',
  marketing: 'Listing ads and the MLS feed',
  reports: 'Key numbers, charts and custom reports',
  communication: 'Messages, announcements and to-dos',
  settings: 'Staff access, change history, backups, extra fields, automations and connected apps',
};

/**
 * Plain-language names for every page in the menu, with a one-line
 * explanation, so someone new to property management can find their way.
 * Keyed by address; the addresses never change. Industry terms stay in
 * brackets where people will meet them elsewhere (forms, accountants, MLS).
 */
const PLAIN = {
  '/app': ['Dashboard', 'Your portfolio at a glance and what needs attention'],
  '/app/notifications': ['Notifications', 'Alerts and updates for you'],
  '/app/calendar': ['Calendar', 'Every date in one place: leases, repairs, bills, tax, insurance and loans'],
  '/app/lease_renewals': ['Lease renewals', 'Offers to renew a lease: new dates and rent, and the answer'],
  '/app/move_out_notices': ['Move-out notices', 'Tenants who told you they are leaving, and when'],
  '/app/deposit_statements': ['Deposit returns', 'After move-out: itemized deductions and the refund'],
  '/app/my_events': ['My events', 'Your own dates and reminders, seen only by you'],
  '/app/approvals': ['Waiting for approval', 'Bills, quotes and changes waiting for your OK'],
  '/app/portal': ['My portal', 'Your own lease, payments and requests'],
  '/app/properties': ['Properties', 'Every property you manage'],
  '/app/buildings': ['Buildings', 'Buildings inside a property'],
  '/app/units': ['Units', 'Apartments, houses and spaces you rent out'],
  '/app/floor_plans': ['Unit layouts', 'Unit types, like 1 bed / 1 bath, with size and rent (floor plans)'],
  '/app/assets': ['Equipment', 'Appliances, heating and cooling, roofs and other items you maintain'],
  '/app/owners': ['Property owners', 'The people or companies who own each property'],
  '/app/loans': ['Loans', 'Mortgages and other loans on each property, with maturity dates'],
  '/app/property_taxes': ['Property tax', 'Tax bills by year: assessed value, installments and what is paid'],
  '/app/property_policies': ['Insurance policies', 'The owner\'s insurance on each property, with renewal dates'],
  '/app/leasing': ['Applicants overview', 'Everyone moving toward a lease, step by step'],
  '/app/prospects': ['Interested renters', 'People who asked about a unit (also called leads or guest cards)'],
  '/app/applications': ['Rental applications', 'Applications to rent, with screening and decisions'],
  '/app/leases': ['Leases', 'Signed rental contracts: dates, rent and tenants'],
  '/app/residents': ['Tenant contacts', 'Names, phone numbers and emails of the people renting'],
  '/app/insurance_policies': ["Renters insurance", "Tenants' own insurance policies"],
  '/app/maintenance': ['Repairs overview', 'Every open repair at a glance'],
  '/app/maintenance/sla': ['Repair time targets', 'How fast repairs should be answered and finished, and which are late (SLAs)'],
  '/app/work_orders': ['Repair requests', 'Each job to fix something (also called work orders)'],
  '/app/vendors': ['Contractors', 'Plumbers, electricians and other companies you hire (vendors)'],
  '/app/bids': ['Contractor quotes', 'Prices contractors offered for a job (bids)'],
  '/app/pm_schedules': ['Scheduled upkeep', 'Regular jobs like filter changes and gutter cleaning (preventive maintenance)'],
  '/app/inspections': ['Inspections', 'Move-in, move-out and routine walk-throughs'],
  '/app/turn_tasks': ['Move-out cleanup', 'Getting a unit ready for the next tenant (make-ready)'],
  '/app/accounting': ['Money overview', 'Rent collected, money owed and bills at a glance'],
  '/app/autopay': ['Autopay', 'Tenants who pay rent automatically from their bank, and how each payment went'],
  '/app/collections': ['Late rent', 'Tenants who owe money, payment plans and follow-ups (collections)'],
  '/app/payments': ['Payments received', 'Rent and other money tenants paid'],
  '/app/charges': ['Rent & fees billed', 'What each tenant was asked to pay (charges)'],
  '/app/bills': ['Bills to pay', 'Invoices from contractors and utilities (payables)'],
  '/app/bank_accounts': ['Bank accounts', 'Your bank accounts and matching them to the books'],
  '/app/budgets': ['Budgets', 'Planned income and spending per property'],
  '/app/accounting/chart': ['Money categories', 'The categories income and spending are sorted into (chart of accounts)'],
  '/app/gl_accounts': ['Money categories list', 'The same categories as a simple list'],
  '/app/projects': ['Renovation projects', 'Bigger jobs with their own budget, like a new roof'],
  '/app/accounting/statements': ['Profit & loss and cash flow', 'Income, spending and cash for any dates (financial statements)'],
  '/app/accounting/recurring': ['Recurring charges', 'Rent and every repeating charge: what posts next, and what needs a look'],
  '/app/accounting/books': ['Books by entity', 'Separate books for each LLC: income statement, balance sheet, trial balance'],
  '/app/accounting/owner-statement': ['Owner reports', 'What each owner earned and was paid this month (owner statements)'],
  '/app/insurance': ['Insurance certificates', 'Proof of insurance from tenants and contractors (COIs)'],
  '/app/violations': ['HOA violations', 'Homeowner association rule breaks, notices and fines'],
  '/app/violations/rules': ['HOA rules', 'The association rules violations are checked against'],
  '/app/jurisdiction_rules': ['City & state rent rules', 'Local limits like late fee caps and notice periods'],
  '/app/marketing': ['Advertising overview', 'Listing ads, where they appear and how they perform'],
  '/app/mls/listings': ['MLS listings', 'Homes for sale from the MLS (the shared real estate listing service)'],
  '/app/mls': ['MLS connection', 'Whether the MLS feed is up to date'],
  '/app/dashboard': ['Key numbers', 'Occupancy, rent collected and other key figures (KPIs)'],
  '/app/reports': ['Report builder', 'Make, save and download your own reports'],
  '/app/insights': ['Suggestions', 'Things worth a look, found in your numbers'],
  '/app/mls/market': ['Local market trends', 'Prices and days on market in your area'],
  '/app/messages': ['Messages', 'Conversations with tenants, owners and contractors'],
  '/app/announcements': ['Announcements', 'Notices sent to all tenants of a property'],
  '/app/tasks': ['To-do list', 'Tasks for you and your team'],
  '/app/settings/team': ['Staff & permissions', 'Who works with you and what each person can see and change'],
  '/app/settings/history': ['Change history', 'Who added, changed or deleted records, and when (audit log)'],
  '/app/settings/backups': ['Backups', 'Daily copies of your data, checked and kept for months; make or download one'],
  '/app/settings/custom-fields': ['Extra fields', 'Add your own fields to properties, units, leases and more'],
  '/app/integrations': ['Connected apps', 'API keys, webhooks and outside services'],
  '/app/workflow_rules': ['Automations', 'Things that happen on their own, like a reminder when rent is late'],
};
/** One record of each plain-named list, for buttons and counts ("New repair request"). */
const PLAIN_ONE = {
  floor_plans: 'unit layout', assets: 'equipment item', owners: 'property owner', prospects: 'interested renter', applications: 'rental application',
  residents: 'tenant', insurance_policies: 'renters insurance policy', work_orders: 'repair request', vendors: 'contractor', bids: 'contractor quote',
  pm_schedules: 'upkeep schedule', turn_tasks: 'cleanup task', payments: 'payment', charges: 'rent or fee charge', bills: 'bill',
  gl_accounts: 'money category', projects: 'renovation project', jurisdiction_rules: 'local rule', tasks: 'to-do', workflow_rules: 'automation', my_events: 'event', lease_renewals: 'renewal offer', deposit_statements: 'deposit statement', move_out_notices: 'move-out notice',
};
const PLAIN_MANY = { assets: 'equipment items', insurance_policies: 'renters insurance policies', charges: 'rent and fee charges', gl_accounts: 'money categories', tasks: 'to-dos', bills: 'bills to pay', owners: 'property owners' };
const plainOne = (name, fallback) => PLAIN_ONE[name] || fallback;
const plainMany = (name, fallback) => PLAIN_MANY[name] || (PLAIN_ONE[name] ? `${PLAIN_ONE[name]}s` : fallback);
const plainLabel = (href, fallback) => (PLAIN[href] ? PLAIN[href][0] : fallback);
const plainHint = (href) => (PLAIN[href] ? PLAIN[href][1] : '');

/** Records offered in "+ New", in order, with a short label. */
const QUICK_CREATE = [
  ['properties', 'Property'], ['units', 'Unit'], ['leases', 'Lease'], ['residents', 'Tenant'], ['prospects', 'Interested renter'],
  ['work_orders', 'Repair request'], ['vendors', 'Contractor'], ['payments', 'Payment received'], ['charges', 'Rent or fee'], ['bills', 'Bill to pay'],
  ['inspections', 'Inspection'], ['tasks', 'To-do'], ['announcements', 'Announcement'], ['insurance_policies', 'Renters insurance'], ['bids', 'Contractor quote'],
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
  if (v === 'all') { db.prepare("UPDATE user_prefs SET workspace_view = NULL, updated_at = datetime('now') WHERE user_id = ?").run(ax.userId); return; } // keeps other choices (dashboard)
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
function build({ hubs = [], resources = [], mls = {}, view = null, path = '' }) {
  const hubMap = new Map(hubs.map(([h, l]) => [h, plainLabel(h, l)]));
  hubMap.set('/app', plainLabel('/app'));
  if (mls.staff) { hubMap.set('/app/mls/listings', plainLabel('/app/mls/listings')); hubMap.set('/app/mls', plainLabel('/app/mls')); }
  if (mls.market) hubMap.set('/app/mls/market', plainLabel('/app/mls/market'));
  const resMap = new Map(resources.map(([n, l]) => [n, plainLabel(`/app/${n}`, l)]));
  const placed = new Set();
  const sections = SECTIONS.map(([key, label, icon, entries]) => {
    const items = [];
    for (const e of entries) {
      if (e.startsWith('/app')) {
        if (hubMap.has(e)) { items.push({ href: e, label: hubMap.get(e), hint: plainHint(e) }); placed.add(e); }
      } else if (resMap.has(e)) { items.push({ href: `/app/${e}`, label: resMap.get(e), hint: plainHint(`/app/${e}`) }); placed.add(e); }
    }
    return { key, label, icon, hint: SECTION_HINTS[key] || '', items };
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
  SECTIONS, SECTION_HINTS, PLAIN, plainLabel, plainHint, plainOne, plainMany, QUICK_CREATE, VIEWS, VIEW_SECTIONS, viewsFor, currentView, setView, build, settleActive, isActive,
  MAX_FAVORITES, cleanHref, favorites, isFavorite, toggleFavorite, renameFavorite, removeFavorite,
};
