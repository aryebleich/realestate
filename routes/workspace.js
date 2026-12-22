'use strict';
// Workspace UI (/app): role-aware pages generated from the resource
// definitions, so the pages enforce exactly the same rules as the API.

const express = require('express');
const R = require('../lib/resources');
const store = require('../db');
const mlsWorkspace = require('./mls-workspace');
const opsRouter = require('./ops');
const nav = require('../lib/nav');
const CF = require('../lib/custom-fields');
const WM = require('../lib/wo-media');

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// Order and grouping of the workspace navigation.
const NAV = [
  ['Portfolio', ['properties', 'buildings', 'units', 'floor_plans', 'owners', 'assets']],
  ['Leasing', ['prospects', 'applications', 'leases', 'lease_renewals', 'residents', 'insurance_policies', 'move_out_notices', 'deposit_statements']],
  ['Maintenance', ['work_orders', 'vendors', 'bids', 'pm_schedules', 'inspections', 'turn_tasks']],
  ['Finance', ['payments', 'charges', 'bills', 'projects', 'bank_accounts', 'budgets', 'gl_accounts']],
  ['Communication', ['announcements', 'tasks', 'my_events']],
  ['Settings', ['workflow_rules', 'jurisdiction_rules']],
];

/**
 * Extra panels for the overview page, all inside the person's scope: KPIs,
 * flagged items, leases ending soon, recent activity and a setup checklist.
 */
function homeData(ax) {
  const reports = require('../lib/reports');
  const insights = require('../lib/insights');
  const staff = ax.isAdmin || ax.roles.has('property_manager');
  const out = { staff, canReport: reports.canReport(ax), week: null, kpis: null, attention: [], ending: [], recentWork: [], recentPay: [], setup: null };
  const total = (n) => R.list(ax, n, { per_page: 1 }).total;
  if (out.canReport) {
    out.kpis = reports.kpis(ax);
    const ids = reports.propertyIdsFor(ax);
    out.attention = insights.list(ids, { isAdmin: ax.isAdmin }).slice(0, 5);
    const ph = ids.map(() => '?').join(',') || 'NULL';
    out.ending = store.db.prepare(`SELECT l.id, l.end_date, u.unit_number, p.name AS property_name,
        (SELECT r.first_name || ' ' || r.last_name FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id ORDER BY lr.role = 'primary' DESC LIMIT 1) AS resident
      FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
      WHERE u.property_id IN (${ph}) AND l.status IN ('active', 'notice') AND l.end_date BETWEEN date('now') AND date('now', '+60 days')
      ORDER BY l.end_date LIMIT 5`).all(...ids);
  }
  // Next 7 days (lib/calendar). The server's day may not be the person's: a day either side is sent,
  // and public/js/main.js shows the 7 days from the device's today.
  const Cal = require('../lib/calendar');
  if (Cal.canUse(ax)) {
    const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const list = Cal.events(ax, day(-1), day(8));
    out.week = { from: day(0), to: day(6), days: [] };
    for (let n = -1; n <= 8; n += 1) {
      const date = day(n);
      out.week.days.push({ date, events: list.filter((e) => e.date === date) });
    }
  }
  if (staff || ax.roles.size) {
    out.recentWork = R.list(ax, 'work_orders', { per_page: 5 }).data;
    out.recentPay = R.list(ax, 'payments', { per_page: 5 }).data;
  }
  if (staff) {
    const steps = [
      ['Add your first property', '/app/properties/new', total('properties') > 0],
      ['Add units to it', '/app/units/new', total('units') > 0],
      ['Add residents and a lease', '/app/leases/new', total('leases') > 0],
      ['Record a payment', '/app/payments/new', total('payments') > 0],
      ['Add a vendor for repairs', '/app/vendors/new', total('vendors') > 0],
    ];
    const done = steps.filter((x) => x[2]).length;
    if (done < steps.length) out.setup = { steps, done };
  }
  return out;
}

module.exports = function workspace({ requireUser, mls, publicBaseUrl, adminEmails, siteName }) {
  const r = express.Router();
  r.use(requireUser, (req, res, next) => {
    req.ax = R.accessFor(req.user);
    res.locals.ax = req.ax;
    res.locals.nav = NAV.map(([group, names]) => [group, names.filter((n) => R.list(req.ax, n, { per_page: 1 }).total > 0 || canCreateSomething(req.ax, n))])
      .filter(([, names]) => names.length);
    res.locals.R = R;
    res.locals.hubs = opsRouter.hubsFor(req.ax);
    res.locals.unread = require('../lib/notify').unreadCount(req.ax.userId);
    res.locals.fmt = (field, value, row) => format(req.ax, field, value, row);
    res.locals.cell = (field, value, row) => cellHtml(req.ax, field, value, row);
    res.locals.when = fmtWhen;
    res.locals.mlsNav = {
      staff: mlsWorkspace.isStaff(req.ax),
      market: mlsWorkspace.canAnalyze(req.ax),
    };
    // Sidebar sections, favorites, quick create and role views (lib/nav.js).
    const view = nav.currentView(req.ax);
    res.locals.workspaceView = view;
    res.locals.views = nav.viewsFor(req.ax);
    res.locals.sideNav = nav.settleActive(nav.build({
      hubs: res.locals.hubs, resources: res.locals.nav.flatMap(([, names]) => names.map((n) => [n, R.getDef(n).label])),
      mls: res.locals.mlsNav, view, path: req.baseUrl + req.path,
    }), (req.baseUrl + req.path).replace(/\/$/, '') || '/app');
    res.locals.plainNav = { label: nav.plainLabel, hint: nav.plainHint, one: nav.plainOne, many: nav.plainMany };
    res.locals.favorites = nav.favorites(req.ax.userId);
    res.locals.currentUrl = req.originalUrl.slice(0, 300);
    res.locals.isFav = res.locals.favorites.some((f) => f.href === req.originalUrl);
    res.locals.quickCreate = nav.QUICK_CREATE.filter(([n]) => R.getDef(n) && canCreateSomething(req.ax, n));
    next();
  });

  // ---- Top bar: search, favorites, role view, and the phone menu ----
  const backTo = (req, fallback = '/app') => {
    const ref = req.get('referer') || '';
    try { const u = new URL(ref); return nav.cleanHref(u.pathname + u.search) || fallback; } catch { return fallback; }
  };
  r.get('/search', (req, res) => {
    const out = require('../lib/search').search(req.ax, req.query.q);
    res.render('app/search', { title: out.q ? `Search: ${out.q}` : 'Search', out });
  });
  r.get('/menu', (req, res) => res.render('app/menu', { title: 'Menu' }));
  r.post('/favorites', (req, res, next) => {
    try { nav.toggleFavorite(req.ax.userId, req.body.href, req.body.label); } catch (err) {
      if (err.status !== 400) return next(err);
      return res.status(400).render('ops/message', { title: 'Favorites', message: err.message, errors: [err.message], back: backTo(req) });
    }
    res.redirect(303, nav.cleanHref(req.body.href) || backTo(req));
  });
  r.post('/favorites/:fid/remove', (req, res) => {
    nav.removeFavorite(req.ax.userId, id(req.params.fid));
    res.redirect(303, backTo(req, '/app/menu'));
  });
  r.post('/favorites/:fid/rename', (req, res, next) => {
    try { nav.renameFavorite(req.ax.userId, id(req.params.fid), req.body.label); } catch (err) {
      if (err.status !== 400) return next(err);
    }
    res.redirect(303, '/app/menu#favorites');
  });
  // ---- Settings → Custom fields (admins, or staff with edit access to Settings) ----
  const canFields = (ax) => ax.isAdmin || ax.level('settings') === 'edit';
  r.get('/settings/custom-fields', (req, res, next) => {
    if (!canFields(req.ax)) return next();
    const resource = CF.supports(req.query.type) ? req.query.type : 'properties';
    res.render('app/custom-fields', {
      title: 'Extra fields', CF, resource, defs: CF.defsFor(resource, { archived: true }).map((d) => ({ ...d, used: CF.usage(d.id) })),
      label: (n) => R.getDef(n).label, saved: req.query.saved === '1', error: typeof req.query.error === 'string' ? req.query.error.slice(0, 300) : '',
    });
  });
  const fieldAction = (fn) => (req, res, next) => {
    if (!canFields(req.ax)) return next();
    let resource = CF.supports(req.body.resource) ? req.body.resource : 'properties';
    try {
      const out = fn(req);
      if (out) resource = out;
    } catch (err) {
      if (err.status !== 400) return next(err);
      return res.redirect(303, `/app/settings/custom-fields?type=${resource}&error=${encodeURIComponent(err.message)}`);
    }
    res.redirect(303, `/app/settings/custom-fields?type=${resource}&saved=1`);
  };
  r.post('/settings/custom-fields', fieldAction((req) => { CF.saveDef({ ...req.body, id: null }, req.ax.userId); }));
  r.post('/settings/custom-fields/:fid(\\d+)', fieldAction((req) => { const d = CF.getDef(Number(req.params.fid)); CF.saveDef({ ...req.body, id: d ? d.id : -1 }, req.ax.userId); return d && d.resource; }));
  r.post('/settings/custom-fields/:fid(\\d+)/:act(archive|restore|up|down)', fieldAction((req) => {
    const fid = Number(req.params.fid); const d = CF.getDef(fid);
    if (!d) throw Object.assign(new Error('Field not found.'), { status: 400 });
    if (['up', 'down'].includes(req.params.act)) CF.move(fid, req.params.act); else CF.setArchived(fid, req.params.act === 'archive');
    return d.resource;
  }));

  r.post('/view', (req, res, next) => {
    try { nav.setView(req.ax, String(req.body.view || '')); } catch (err) {
      if (err.status !== 400) return next(err);
    }
    const v = nav.currentView(req.ax);
    res.redirect(303, v === 'resident' || v === 'vendor' ? '/app/portal' : '/app');
  });

  r.use(require('./team')());
  r.use(require('./history')());
  r.use(require('./backups')());
  r.use(require('./violations')());
  r.use(require('./collections')());
  if (mls) r.use('/mls', mlsWorkspace({ mls, publicBaseUrl, adminEmails }));
  r.use(opsRouter({ siteName, publicBaseUrl }));

  const id = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : null);

  // keep: the value already saved, offered even when that account has since been turned off.
  function refOptions(ax, field, keep = null) {
    if (field.type !== 'ref' || field.ref === 'users') return [];
    const def = R.getDef(field.ref);
    // The chart can be longer than one page; anyone who may read one account may read them all.
    const rows = field.ref === 'gl_accounts'
      ? (R.list(ax, 'gl_accounts', { per_page: 1 }).total ? store.db.prepare('SELECT * FROM gl_accounts ORDER BY code').all() : [])
      : R.list(ax, field.ref, { per_page: 100 }).data;
    return rows
      .filter((row) => field.ref !== 'gl_accounts' || row.active || row.id === keep)
      .map((row) => ({ id: row.id, label: refLabel(def, row) }));
  }

  function renderForm(req, res, def, { row = null, values = {}, errors = [], status = 200 }) {
    const fields = R.writableFields(req.ax, def, row);
    res.status(status).render('app/form', {
      title: row ? `Edit ${def.title(row)}` : `New ${nav.plainOne(def.name, def.singular.toLowerCase())}`,
      def, row, fields, values, errors, cfRows: CF.rowsFor(def.name, row ? row.id : null, { showPrivate: R.seesPrivate(req.ax, def) }),
      options: Object.fromEntries(fields.filter((x) => x.type === 'ref').map((x) => [x.name, refOptions(req.ax, x, row ? row[x.name] : null)])),
      mediaForm: def.name === 'work_orders' && !row ? { accept: WM.ACCEPT, perUpload: WM.PER_UPLOAD, videoMb: Math.round(WM.VIDEO_MAX / 1048576), photoMb: Math.round(WM.PHOTO_MAX / 1048576) } : null,
    });
  }

  r.get('/', (req, res) => {
    // Someone who chose their tenant or vendor view starts on their portal.
    if (['resident', 'vendor'].includes(res.locals.workspaceView)) return res.redirect(303, '/app/portal');
    const home = homeData(req.ax);
    // Staff, owners and admins get the portfolio command center (filters: segment, state, search, sort, page).
    const cc = home.canReport ? require('../lib/portfolio').build(req.ax, req.query) : null;
    const dash = require('../lib/dashboard-prefs').layout(req.ax.userId, home, cc);
    // Cost of empty units at the properties this person sees (admins, staff, owners).
    const vacancy = req.ax.isAdmin || req.ax.staff || req.ax.roles.has('owner')
      ? require('../lib/maintenance').vacancySummary(R.list(req.ax, 'properties', {}, { max: 5000 }).data.map((p) => p.id)) : null;
    res.render('app/overview', { title: 'Dashboard', overview: R.overview(req.ax), home, cc, dash, vacancy, svg: cc ? require('../lib/dashboard-svg') : null });
  });

  // Dashboard choices (lib/dashboard-prefs): which boxes show, and their order. Only boxes that apply are listed.
  const dashBoxes = (ax) => { const home = homeData(ax); return require('../lib/dashboard-prefs').available(home, home.canReport); };
  r.get('/my-dashboard', (req, res) => {
    const DP = require('../lib/dashboard-prefs');
    const can = dashBoxes(req.ax);
    const p = DP.get(req.ax.userId);
    res.render('app/dashboard-customize', { title: 'Choose what the dashboard shows', rows: p.order.filter((k) => can.includes(k)).map((k) => ({ key: k, ...DP.LABEL[k], shown: !p.hidden.includes(k) })),
      saved: req.query.saved === '1', wasReset: req.query.reset === '1' });
  });
  r.post('/my-dashboard', (req, res) => {
    const DP = require('../lib/dashboard-prefs');
    if (req.body.reset) { DP.reset(req.ax.userId); return res.redirect(303, '/app/my-dashboard?reset=1'); }
    const can = dashBoxes(req.ax);
    const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
    const p = DP.get(req.ax.userId);
    const shown = list(req.body.show);
    // Boxes on this form follow the checkboxes; boxes that do not apply to the person keep their saved choice.
    const hidden = [...p.hidden.filter((k) => !can.includes(k)), ...can.filter((k) => !shown.includes(k))];
    let order = p.order;
    const [key, dir] = String(req.body.move || '').split(':');
    if (key && ['up', 'down'].includes(dir)) order = DP.move(order, key, dir, can);
    DP.save(req.ax.userId, { order, hidden });
    res.redirect(303, `/app/my-dashboard?saved=1${key ? `#box-${encodeURIComponent(key)}` : ''}`);
  });

  // The calendar (lib/calendar): every date the person may see, by month or as a list.
  const calPage = (req, res, next, extra = {}) => {
    const Cal = require('../lib/calendar');
    if (!Cal.canUse(req.ax)) return next();
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '') ? req.query.month : new Date().toISOString().slice(0, 7);
    const grid = Cal.monthGrid(month);
    const groups = Cal.groupsFor(req.ax);
    const group = groups.some((g) => g.key === req.query.group) ? req.query.group : '';
    const props = Cal.propertiesFor(req.ax);
    const pid = props.some((p) => p.id === Number(req.query.property)) ? Number(req.query.property) : null;
    const types = group ? Cal.typesFor(req.ax).filter((t) => t.group === group).map((t) => t.key) : null;
    const list = Cal.events(req.ax, grid.from, grid.to, { types, propertyId: pid });
    const byDay = new Map();
    for (const e of list) { if (!byDay.has(e.date)) byDay.set(e.date, []); byDay.get(e.date).push(e); }
    const [y, m] = month.split('-').map(Number);
    const shift = (n) => { const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
    const keep = (extra) => `?${new URLSearchParams({ ...(group ? { group } : {}), ...(pid ? { property: pid } : {}), ...extra })}`;
    res.render('app/calendar', {
      title: 'Calendar', month, grid, byDay, groups, group, props, pid, monthEvents: list.filter((e) => e.date.slice(0, 7) === month),
      monthName: new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 1))),
      prevHref: keep({ month: shift(-1) }), nextHref: keep({ month: shift(1) }), explicitMonth: Boolean(req.query.month),
      usd0: (c) => (c === null || c === undefined ? '' : money.format(Math.round(c / 100)).replace(/\.00$/, '')),
      feed: require('../lib/calendar-feed').status(req.ax.userId), feedUrl: '', feedDone: req.query.feed === 'off' ? 'off' : '', ...extra,
    });
  };
  r.get('/calendar', (req, res, next) => calPage(req, res, next));
  // The private subscription link: made or replaced here and shown once (only its hash is kept), or turned off.
  r.post('/calendar/feed', (req, res, next) => {
    const Cal = require('../lib/calendar');
    const CF = require('../lib/calendar-feed');
    if (!Cal.canUse(req.ax)) return next();
    if (req.body.action === 'off') { CF.remove(req.ax.userId); return res.redirect(303, '/app/calendar?feed=off#subscribe'); }
    const token = CF.create(req.ax.userId);
    res.set('Cache-Control', 'no-store');
    calPage(req, res, next, { explicitMonth: true, feedUrl: `${String(publicBaseUrl || '').replace(/\/$/, '')}/feeds/calendar/${token}.ics`, feedDone: 'new' });
  });

  // Import properties and units from a spreadsheet (lib/csv-import): preview first, then all or nothing.
  const CI = require('../lib/csv-import');
  const importTypes = (ax) => CI.TYPES.filter((n) => canCreateSomething(ax, n) || (n === 'units' && R.list(ax, 'properties', {}, { max: 1 }).data.some((p) => R.manages(ax, p.id, 'properties'))));
  const csvUpload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: CI.MAX_BYTES, fieldSize: CI.MAX_BYTES, files: 1 } }).single('file');
  const importPage = (req, res, extra = {}) => {
    const types = importTypes(req.ax);
    if (!types.length) return res.status(404).render('error', { title: 'Not found', message: 'This page does not exist.' });
    const type = types.includes(extra.type || req.query.type) ? (extra.type || req.query.type) : types[0];
    res.status(extra.status || 200).render('app/import', { title: 'Import from a spreadsheet', types, type, preview: null, batch: null, error: '', done: null, maxRows: CI.MAX_ROWS,
      labelOf: (n) => R.getDef(n).label, ...extra, type });
  };
  r.get('/import', (req, res) => importPage(req, res));
  r.get('/import/template.csv', (req, res, next) => {
    const types = importTypes(req.ax);
    const type = types.includes(req.query.type) ? req.query.type : null;
    if (!type) return next();
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${type}-import-template.csv"`).send(CI.template(req.ax, type));
  });
  r.post('/import', (req, res, next) => csvUpload(req, res, (err) => {
    const type = String(req.body && req.body.type || '');
    if (err) return importPage(req, res, { type, status: 400, error: err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 2 MB. Split it into smaller files.' : 'The upload could not be read. Try again.' });
    if (!importTypes(req.ax).includes(type)) return importPage(req, res, { status: 403, error: 'You cannot add records of this type.' });
    const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.csv || '');
    if (!text.trim()) return importPage(req, res, { type, status: 400, error: 'Choose a CSV file, or paste the rows into the box.' });
    try {
      const preview = CI.run(req.ax, type, text);
      const batch = CI.saveBatch(req.ax.userId, type, req.file ? req.file.originalname : 'pasted rows', text, preview.rows.length);
      importPage(req, res, { type, preview, batch: CI.getBatch(batch, req.ax.userId) });
    } catch (e) {
      if (e.status !== 400) return next(e);
      importPage(req, res, { type, status: 400, error: e.message });
    }
  }));
  r.post('/import/:bid(\\d+)/commit', (req, res, next) => {
    const batch = CI.getBatch(Number(req.params.bid), req.ax.userId);
    if (!batch) return next();
    if (batch.status === 'imported') return importPage(req, res, { type: batch.resource, batch, done: { created: batch.created_count, updated: batch.updated_count } });
    if (!importTypes(req.ax).includes(batch.resource)) return importPage(req, res, { status: 403, error: 'You cannot add records of this type.' });
    try {
      const result = CI.run(req.ax, batch.resource, batch.csv_text, { commit: true });
      if (!result.committed) return importPage(req, res, { type: batch.resource, status: 400, preview: result, batch, error: 'Nothing was imported: some rows have problems. Fix them in the file and upload it again.' });
      CI.markImported(batch.id, result.created, result.updated);
      importPage(req, res, { type: batch.resource, batch: CI.getBatch(batch.id, req.ax.userId), done: { created: result.created, updated: result.updated } });
    } catch (e) {
      if (e.status !== 400) return next(e);
      importPage(req, res, { type: batch.resource, status: 400, error: e.message });
    }
  });

  r.param('resource', (req, res, next, name) => {
    req.def = R.getDef(name);
    return req.def ? next() : next('route');
  });

  r.get('/:resource', (req, res, next) => {
    let result; let filterError = '';
    try { result = R.list(req.ax, req.def.name, req.query); } catch (e) {
      if (!(e instanceof R.ValidationError)) return next(e);
      result = { data: [], page: 1, pages: 1, per_page: 25, total: 0 };
      filterError = e.errors.join(' ');
    }
    // Landlords see their properties as cards with occupancy, rent and open repairs.
    let propCards = null;
    if (req.def.name === 'properties' && result.data.length && require('../lib/reports').canReport(req.ax)) {
      const mine = result.data.map((p) => p.id).filter((pid) => canSeeHub(req.ax, pid));
      if (mine.length === result.data.length) propCards = require('../lib/property-hub').cards(mine);
    }
    // Custom fields: chosen columns and choice / yes-no filters (lib/custom-fields).
    const showPrivate = CF.supports(req.def.name) && R.seesPrivate(req.ax, req.def);
    const cfCols = CF.supports(req.def.name) ? CF.listColumns(req.def.name, showPrivate) : [];
    const cfVals = CF.valuesForMany(req.def.name, result.data.map((x) => x.id), cfCols);
    const cfFilters = CF.supports(req.def.name) ? CF.filterable(req.def.name, showPrivate).slice(0, 3) : [];
    res.render('app/list', { title: req.def.label, def: req.def, ...result, propCards, canCreate: canCreateSomething(req.ax, req.def.name),
      cfCols, cfVals, cfFilters, cfText: CF.display, filterError, exportHref: `/app/${req.def.name}/export.csv${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`,
      usd0: (c) => money.format(Math.round((c || 0) / 100)).replace(/\.00$/, '') });
  });

  // The list as a spreadsheet: same filters and search, only what the person may see.
  r.get('/:resource/export.csv', (req, res, next) => {
    let out;
    try { out = require('../lib/list-export').exportCsv(req.ax, req.def.name, req.query); } catch (e) {
      if (e instanceof R.ValidationError) return res.status(400).type('text/plain').send(e.errors.join(' '));
      return next(e);
    }
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${req.def.name}-${new Date().toISOString().slice(0, 10)}.csv"`);
    if (out.truncated) res.set('X-Export-Truncated', `${out.count} of ${out.total}`);
    res.send(out.csv);
  });

  r.get('/:resource/new', (req, res) => {
    const values = {};
    for (const field of req.def.fields) if (req.query[field.name]) values[field.name] = String(req.query[field.name]);
    renderForm(req, res, req.def, { values });
  });

  // A new work order may come with photos and videos (multipart form).
  r.post('/work_orders', WM.receive('media'));
  r.post('/:resource', (req, res, next) => {
    const input = pick(req.body, R.writableFields(req.ax, req.def, null));
    const cfIn = CF.fromForm(req.def.name, req.body);
    if (cfIn) input.custom_fields = cfIn;
    const files = req.def.name === 'work_orders' ? (req.files || []) : [];
    const mediaErrors = req.mediaError ? [req.mediaError] : WM.check(files);
    if (mediaErrors.length) {
      WM.discard(files);
      return renderForm(req, res, req.def, { values: req.body, errors: mediaErrors, status: 400 });
    }
    try {
      const row = R.create(req.ax, req.def.name, input, { source: 'form' });
      let q = 'saved=1';
      if (files.length) {
        try { q += `&media_added=${WM.add(req.ax, row, files, { stage: 'report' }).length}`; } catch (err) {
          if (![400, 403].includes(err.status)) throw err;
          q += `&media_error=${encodeURIComponent(err.message.slice(0, 300))}`;
        }
      }
      res.redirect(303, `/app/${req.def.name}/${row.id}?${q}${files.length ? '#media' : ''}`);
    } catch (err) {
      WM.discard(files);
      if (err instanceof R.ValidationError || err.status === 403) {
        return renderForm(req, res, req.def, { values: req.body, errors: err.errors || [err.message], status: err.status || 400 });
      }
      next(err);
    }
  });

  r.get('/:resource/:id', (req, res, next) => {
    const row = R.get(req.ax, req.def.name, id(req.params.id));
    if (!row) return next();
    if (req.def.name === 'properties' && req.query.tab !== 'details' && canSeeHub(req.ax, row.id)) return renderHub(req, res, row);
    if (req.def.name === 'units' && req.query.tab !== 'details' && canSeeHub(req.ax, row.property_id)) return renderUnit(req, res, row);
    if (req.def.name === 'owners' && req.query.tab !== 'details') return renderEntity(req, res, row);
    renderDetail(req, res, row, {});
  });

  r.get('/properties/:id/rent-roll.csv', (req, res, next) => {
    const row = R.get(req.ax, 'properties', id(req.params.id));
    if (!row || !canSeeHub(req.ax, row.id)) return next();
    const csv = require('../lib/reports').toCsv(require('../lib/property-hub').rentRoll(row));
    const slug = String(row.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'property';
    res.type('text/csv').set('Content-Disposition', `attachment; filename="rent-roll-${slug}-${new Date().toISOString().slice(0, 10)}.csv"`).send(csv);
  });

  // Owners and managers get a landlord's overview of the property; everyone
  // else (and ?tab=details) gets the generic record page.
  const ownsProperty = (ax, pid) => ax.roles.has('owner') && Boolean(store.db.prepare(
    'SELECT 1 FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ? AND po.property_id = ?').get(ax.userId, pid));
  const canSeeHub = (ax, pid) => R.manages(ax, pid) || require('../lib/reports').propertyIdsFor(ax).includes(pid);
  function renderHub(req, res, row) {
    const PH = require('../lib/property-hub');
    const sees = Object.fromEntries(['accounting', 'maintenance', 'leasing', 'documents', 'financials'].map((sec) => [sec,
      req.ax.isAdmin || ownsProperty(req.ax, row.id) || req.ax.level(sec) !== 'none']));
    const hub = PH.forProperty(row, { financials: sees.financials });
    // Tabs keep their own address (?tab=units); a tab the person may not see falls back to the overview.
    const tabs = PH.TABS.filter(([, , sec]) => !sec || sees[sec]);
    const tab = tabs.some(([k]) => k === req.query.tab) ? req.query.tab : 'overview';
    const tabData = tab === 'leases' ? PH.leasesTab(row.id, { accounting: sees.accounting })
      : tab === 'money' ? PH.moneyTab(row.id) : tab === 'repairs' ? PH.repairsTab(row.id) : null;
    res.render('app/property', {
      tab, tabs, tabData,
      title: row.name, def: req.def, row: R.present(req.ax, 'properties', row), hub,
      canManage: R.manages(req.ax, row.id),
      sharedCosts: require('../lib/cam').hasSharedCostLeases(row.id),
      // What this person may see and do on the page, by section of their role.
      sees,
      may: Object.fromEntries(['accounting', 'maintenance', 'leasing', 'documents', 'properties', 'financials'].map((sec) => [sec, R.manages(req.ax, row.id, sec)])),
      canEdit: req.def.canUpdate(req.ax, row),
      saved: req.query.saved === '1',
      done: typeof req.query.done === 'string' ? req.query.done.slice(0, 300) : '',
      error: typeof req.query.error === 'string' ? req.query.error.slice(0, 300) : '',
      usd: (c) => (c === null || c === undefined ? '—' : money.format(c / 100)),
      usd0: (c) => (c === null || c === undefined ? '—' : money.format(Math.round(c / 100)).replace(/\.00$/, '')),
    });
  }

  // The owner / legal entity page (lib/entities). Money follows the role's sections.
  const entitySees = (ax, row) => {
    const own = ax.roles.has('owner') && row.user_id === ax.userId;
    return {
      financials: ax.isAdmin || own || ax.level('financials') !== 'none',
      accounting: ax.isAdmin || own || ax.level('accounting') !== 'none',
      tax: require('../lib/tax1099').canManage(ax),
    };
  };
  function renderEntity(req, res, row) {
    const E = require('../lib/entities');
    const sees = entitySees(req.ax, row);
    const ent = E.forEntity(row.id, sees);
    const canEdit = req.def.canUpdate(req.ax, row);
    const msg = (v) => (typeof v === 'string' ? v.slice(0, 300) : '');
    res.render('app/entity', {
      title: row.name, ent, sees, canEdit, row: R.present(req.ax, 'owners', row),
      canFile: canEdit && (req.ax.isAdmin || req.ax.level('ownership') === 'edit'),
      payers: sees.tax && canEdit ? require('../lib/tax1099').payers() : [],
      saved: req.query.saved === '1', done: msg(req.query.done), error: msg(req.query.error),
      usd0: (c) => (c === null || c === undefined ? '—' : money.format(Math.round(c / 100)).replace(/\.00$/, '')),
    });
  }
  const entityDo = (fn) => (req, res, next) => {
    const row = R.get(req.ax, 'owners', id(req.params.id));
    if (!row || !R.getDef('owners').canUpdate(req.ax, row)) return next();
    try { res.redirect(303, `/app/owners/${row.id}?done=${encodeURIComponent(fn(row, req))}`); } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      res.redirect(303, `/app/owners/${row.id}?error=${encodeURIComponent(e.message)}`);
    }
  };
  r.post('/owners/:id/report-filed', entityDo((row, req) => {
    if (!(req.ax.isAdmin || req.ax.level('ownership') === 'edit')) throw Object.assign(new Error('Only staff who edit ownership records can do this.'), { status: 403 });
    return `Annual report marked filed. The next one is due ${require('../lib/entities').markReportFiled(row.id)}.`;
  }));
  r.post('/owners/:id/tax-payer', entityDo((row, req) => {
    if (!require('../lib/tax1099').canManage(req.ax)) throw Object.assign(new Error('Only staff who handle 1099s can link a payer.'), { status: 403 });
    require('../lib/entities').setTaxPayer(row.id, req.body.tax_payer_id ? id(req.body.tax_payer_id) : null);
    return req.body.tax_payer_id ? 'Linked to the 1099 payer.' : '1099 payer unlinked.';
  }));

  // Property tax installments and insurance renewals (lib/property-costs): owner's financials, edit.
  const costDo = (resource, fn) => (req, res, next) => {
    const row = R.get(req.ax, resource, id(req.params.id));
    if (!row) return next();
    try {
      if (!R.manages(req.ax, row.property_id, 'financials')) throw Object.assign(new Error('Your role cannot change owner\'s financials on this property.'), { status: 403 });
      res.redirect(303, `/app/properties/${row.property_id}?done=${encodeURIComponent(fn(row, req))}`);
    } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      res.redirect(303, `/app/properties/${row.property_id}?error=${encodeURIComponent(e.message)}`);
    }
  };
  r.post('/property_taxes/:id/paid', costDo('property_taxes', (row, req) => {
    const n = Number(req.body.installment);
    const date = typeof req.body.paid_on === 'string' && req.body.paid_on ? req.body.paid_on : undefined;
    require('../lib/property-costs').markPaid(row.id, n, date);
    return `${row.tax_year} property tax installment ${n} marked paid.`;
  }));
  r.post('/property_policies/:id/renew', costDo('property_policies', (row, req) => {
    const premium = typeof req.body.premium === 'string' && req.body.premium.trim() ? Math.round(Number(req.body.premium.replace(/[$,\s]/g, '')) * 100) : undefined;
    if (premium !== undefined && !(Number.isFinite(premium) && premium >= 0)) throw Object.assign(new Error('Enter the new premium as an amount, like 2450.00.'), { status: 400 });
    require('../lib/property-costs').renewPolicy(row.id, { premium_cents: premium, uid: req.ax.userId });
    return `${row.carrier} policy renewed for another year.`;
  }));

  // The unit page (lib/unit-hub). Sections follow the person's staff role.
  function renderUnit(req, res, row) {
    const pid = row.property_id;
    const sees = Object.fromEntries(['accounting', 'maintenance', 'leasing', 'tenants'].map((sec) => [sec,
      req.ax.isAdmin || ownsProperty(req.ax, pid) || req.ax.level(sec) !== 'none']));
    const hub = require('../lib/unit-hub').forUnit(row.id, sees);
    res.render('app/unit', {
      title: `Unit ${row.unit_number} · ${hub.property.name}`, row: R.present(req.ax, 'units', row), hub, sees,
      may: Object.fromEntries(['accounting', 'maintenance', 'leasing', 'properties'].map((sec) => [sec, R.manages(req.ax, pid, sec)])),
      canEdit: req.def.canUpdate(req.ax, row), saved: req.query.saved === '1',
      cfRows: CF.rowsFor('units', row.id, { showPrivate: R.seesPrivate(req.ax, req.def) }),
      usd0: (c) => (c === null || c === undefined ? '—' : money.format(Math.round(c / 100)).replace(/\.00$/, '')),
    });
  }

  function workOrderMedia(req, row) {
    const items = WM.list(req.ax, row);
    const msg = (v) => (typeof v === 'string' ? v.slice(0, 400) : '');
    return {
      groups: WM.grouped(items), total: items.length, canAdd: WM.canAdd(req.ax, row), role: WM.roleFor(req.ax, row),
      stages: WM.STAGES, accept: WM.ACCEPT, perUpload: WM.PER_UPLOAD, videoMb: Math.round(WM.VIDEO_MAX / 1048576), photoMb: Math.round(WM.PHOTO_MAX / 1048576),
      added: Number(req.query.media_added) || 0, removed: req.query.media_removed === '1', error: msg(req.query.media_error), size: WM.sizeLabel,
    };
  }

  // Deposit return data for a lease page (button) and a deposit statement page (figures, deductions, suggestions).
  function depositInfo(ax, def, row) {
    if (!['leases', 'deposit_statements'].includes(def.name)) return null;
    const D = require('../lib/deposits');
    const pid = def.propertyOf(row);
    const canMoney = R.manages(ax, pid, 'accounting');
    if (def.name === 'leases') {
      if (!canMoney || !['active', 'notice', 'ended'].includes(row.status)) return null;
      const mo = store.db.prepare("SELECT id FROM inspections WHERE unit_id = ? AND kind = 'move_out' ORDER BY scheduled_on DESC, id DESC LIMIT 1").get(row.unit_id);
      const notice = require('../lib/move-out').openFor(row.id);
      return { open: D.forLease(row.id) || null, held: Math.max(0, D.held(row.id)), moveOutId: mo ? mo.id : null,
        moveOutOn: notice ? notice.move_out_on : row.end_date, forwarding: notice ? notice.forwarding_address : null };
    }
    return { canMoney, figures: D.figures(row), suggestions: D.suggestions(row), note: D.LEGAL_NOTE, methods: D.REFUND_METHODS, usd: D.usd };
  }

  function moveOutInfo(ax, def, row) {
    const MO = require('../lib/move-out');
    if (def.name === 'leases') { const n = MO.openFor(row.id); return n ? { notice: n } : null; }
    if (def.name !== 'move_out_notices') return null;
    return { facts: MO.facts(row), reasons: MO.REASONS, note: MO.LEGAL_NOTE, canAct: R.manages(ax, def.propertyOf(row), 'leasing') };
  }

  function renderDetail(req, res, row, { errors = [], values = null, status = 200 }) {
    const def = req.def;
    const editable = def.canUpdate(req.ax, row) ? R.writableFields(req.ax, def, row) : [];
    const children = (def.children || [])
      .filter(([name]) => R.list(req.ax, name, { per_page: 1 }).total >= 0)
      .map(([name, key]) => ({ def: R.getDef(name), key, ...R.list(req.ax, name, { [key]: row.id, per_page: 5 }) }))
      .filter((c) => c.total > 0 || canCreateSomething(req.ax, c.def.name));
    res.status(status).render('app/detail', {
      title: def.title(row),
      def, row: R.present(req.ax, def.name, row), editable, errors, cfRows: CF.rowsFor(def.name, row.id, { showPrivate: R.seesPrivate(req.ax, def) }),
      values: values || Object.fromEntries(editable.map((x) => [x.name, formValue(x, row[x.name])])),
      options: Object.fromEntries(editable.filter((x) => x.type === 'ref').map((x) => [x.name, refOptions(req.ax, x, row[x.name])])),
      canDelete: def.canDelete(req.ax, row),
      children,
      saved: req.query.saved === '1',
      hubLink: (def.name === 'properties' && canSeeHub(req.ax, row.id)) || (def.name === 'units' && canSeeHub(req.ax, row.property_id)) || def.name === 'owners',
      propertyTabs: def.name === 'properties' && canSeeHub(req.ax, row.id) ? require('../lib/property-hub').TABS.filter(([, , sec]) => !sec
        || req.ax.isAdmin || ownsProperty(req.ax, row.id) || req.ax.level(sec) !== 'none') : null,
      audit: R.auditTrail(req.ax, def.name, row.id),
      leaseResidents: def.name === 'leases' ? R.leaseResidents(req.ax, row.id) : null,
      renewal: def.name === 'leases' && R.list(req.ax, 'lease_renewals', { per_page: 1 }).total >= 0 && R.manages(req.ax, def.propertyOf(row), 'leasing')
        ? { open: require('../lib/renewals').forLease(row.id).find((x) => ['draft', 'offered'].includes(x.status)) || null, suggest: require('../lib/renewals').suggest(row) } : null,
      deposit: depositInfo(req.ax, def, row),
      moveOut: moveOutInfo(req.ax, def, row),
      sla: def.name === 'work_orders' ? require('../lib/sla') : null,
      propertyOwners: def.name === 'properties' ? R.propertyOwners(req.ax, row.id) : null,
      managers: def.name === 'properties' && (req.ax.isAdmin || R.manages(req.ax, row.id)) ? R.propertyManagers(row.id) : null,
      canManage: def.propertyOf ? R.manages(req.ax, def.propertyOf(row)) : req.ax.isAdmin,
      media: def.name === 'work_orders' ? workOrderMedia(req, row) : null,
      residentOptions: def.name === 'leases' ? R.list(req.ax, 'residents', { per_page: 100 }).data : [],
      ownerOptions: def.name === 'properties' ? R.list(req.ax, 'owners', { per_page: 100 }).data : [],
      managerCandidates: def.name === 'properties' && req.ax.isAdmin
        ? store.db.prepare("SELECT u.id, u.display_name, u.email FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'property_manager' ORDER BY u.display_name").all()
        : [],
    });
  }

  r.post('/:resource/:id', (req, res, next) => {
    const row = R.get(req.ax, req.def.name, id(req.params.id));
    if (!row) return next();
    const input = pick(req.body, R.writableFields(req.ax, req.def, row));
    const cfIn = CF.fromForm(req.def.name, req.body);
    if (cfIn) input.custom_fields = cfIn;
    try {
      R.update(req.ax, req.def.name, row.id, input, { source: 'form' });
      res.redirect(303, `/app/${req.def.name}/${row.id}?${['properties', 'units', 'owners'].includes(req.def.name) ? 'tab=details&' : ''}saved=1`);
    } catch (err) {
      if (err instanceof R.ValidationError || err.status === 403) {
        return renderDetail(req, res, row, { errors: err.errors || [err.message], values: req.body, status: err.status || 400 });
      }
      next(err);
    }
  });

  r.post('/:resource/:id/delete', (req, res, next) => {
    try {
      const row = R.remove(req.ax, req.def.name, id(req.params.id));
      if (!row) return next();
      res.redirect(303, `/app/${req.def.name}`);
    } catch (err) {
      const row = R.get(req.ax, req.def.name, id(req.params.id));
      if (row && (err instanceof R.ValidationError || err.status === 403)) {
        return renderDetail(req, res, row, { errors: err.errors || [err.message], status: err.status || 400 });
      }
      next(err);
    }
  });

  // ----- lease residents / property owners / property managers -----
  const back = (res, path) => res.redirect(303, path);
  const formError = (req, res, resource, rowId, err, next) => {
    req.def = R.getDef(resource);
    const row = R.get(req.ax, resource, rowId);
    if (!row) return next();
    if (err instanceof R.ValidationError || err.status === 403) {
      return renderDetail(req, res, row, { errors: err.errors || [err.message], status: err.status || 400 });
    }
    next(err);
  };

  r.post('/leases/:id/residents', (req, res, next) => {
    try {
      if (!R.addLeaseResident(req.ax, id(req.params.id), req.body)) return next();
      back(res, `/app/leases/${req.params.id}`);
    } catch (err) { formError(req, res, 'leases', id(req.params.id), err, next); }
  });
  r.post('/leases/:id/residents/:rid/delete', (req, res, next) => {
    try {
      if (!R.removeLeaseResident(req.ax, id(req.params.id), id(req.params.rid))) return next();
      back(res, `/app/leases/${req.params.id}`);
    } catch (err) { formError(req, res, 'leases', id(req.params.id), err, next); }
  });
  r.post('/properties/:id/owners', (req, res, next) => {
    try {
      if (!R.setPropertyOwner(req.ax, id(req.params.id), req.body)) return next();
      back(res, `/app/properties/${req.params.id}`);
    } catch (err) { formError(req, res, 'properties', id(req.params.id), err, next); }
  });
  r.post('/properties/:id/owners/:oid/delete', (req, res, next) => {
    try {
      if (!R.removePropertyOwner(req.ax, id(req.params.id), id(req.params.oid))) return next();
      back(res, `/app/properties/${req.params.id}`);
    } catch (err) { formError(req, res, 'properties', id(req.params.id), err, next); }
  });
  // Assigning managers to a property is an admin decision.
  r.post('/properties/:id/managers', (req, res, next) => {
    const pid = id(req.params.id);
    if (!req.ax.isAdmin || !R.get(req.ax, 'properties', pid)) return next();
    const uid = id(String(req.body.user_id || ''));
    const isManager = uid && store.db.prepare("SELECT 1 FROM user_roles WHERE user_id = ? AND role = 'property_manager'").get(uid);
    if (isManager) store.db.prepare('INSERT OR IGNORE INTO property_staff (property_id, user_id) VALUES (?, ?)').run(pid, uid);
    back(res, `/app/properties/${pid}`);
  });
  r.post('/properties/:id/managers/:uid/delete', (req, res, next) => {
    const pid = id(req.params.id);
    if (!req.ax.isAdmin || !R.get(req.ax, 'properties', pid)) return next();
    store.db.prepare('DELETE FROM property_staff WHERE property_id = ? AND user_id = ?').run(pid, id(req.params.uid));
    back(res, `/app/properties/${pid}`);
  });

  return r;
};

function canCreateSomething(ax, name) {
  if (name === 'applications') return false; // applicants use the public form
  if (name === 'my_events') return require('../lib/calendar').canUse(ax); // everyone with a calendar, for themselves
  if (ax.isAdmin) return true;
  ax = R.gate(ax, R.getDef(name)?.section, 'edit');
  if (['properties', 'owners', 'residents', 'vendors'].includes(name)) return ax.roles.has('property_manager');
  if (name === 'work_orders') return ax.roles.has('property_manager') || ax.roles.has('resident');
  if (name === 'applications') return false; // applicants use the public form
  if (name === 'gl_accounts') return require('../lib/chart').canManage(ax);
  if (name === 'insurance_policies') return ax.roles.has('property_manager') || ax.roles.has('resident');
  if (name === 'bills' || name === 'bids') return ax.roles.has('property_manager') || ax.roles.has('vendor');
  return ax.roles.has('property_manager');
}

function pick(body, fields) {
  const out = {};
  for (const field of fields) {
    if (field.type === 'bool') out[field.name] = body[field.name] ? '1' : '0';
    else if (body[field.name] !== undefined) out[field.name] = body[field.name];
  }
  return out;
}

function refLabel(def, row) {
  if (!def) return `#${row.id}`;
  let label = def.title(row);
  if (row.property_id && def.name !== 'properties') {
    const p = store.db.prepare('SELECT name FROM properties WHERE id = ?').get(row.property_id);
    if (p) label = `${p.name} · ${label}`;
  }
  return label;
}

function formValue(field, value) {
  if (value === null || value === undefined) return '';
  if (field.type === 'money') return (value / 100).toFixed(2);
  return String(value);
}

// Display helpers for list and detail pages ------------------------------------------
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const TONE = {
  good: ['active', 'paid', 'succeeded', 'completed', 'approved', 'occupied', 'leased', 'signed', 'passed', 'resolved', 'done', 'current', 'cleared', 'posted', 'accepted', 'won', 'sent', 'reconciled'],
  warn: ['new', 'open', 'pending', 'pending_signature', 'pending_approval', 'notice', 'in_progress', 'scheduled', 'make_ready', 'assigned', 'on_hold', 'submitted', 'partial', 'partially_paid', 'high', 'review', 'screening', 'expiring', 'contacted', 'touring'],
  bad: ['emergency', 'failed', 'overdue', 'void', 'voided', 'rejected', 'denied', 'declined', 'expired', 'terminated', 'evicted', 'returned', 'chargeback', 'lost', 'refunded'],
  muted: ['draft', 'cancelled', 'ended', 'closed', 'inactive', 'archived', 'vacant', 'low', 'normal', 'other', 'withdrawn', 'offline'],
};
const toneOf = (v) => Object.keys(TONE).find((t) => TONE[t].includes(v)) || 'neutral';
const humanize = (v) => { const s = String(v).replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
const dateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const dateTimeFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
/** "2026-12-01" → "Dec 1, 2026"; "2026-12-08 19:00:30" → "Dec 8, 2026, 7:00 PM UTC" (or date only). */
function fmtWhen(v, { time = true } = {}) {
  if (!v) return '—';
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/.exec(String(v));
  if (!m) return String(v);
  const d = new Date(`${m[1]}T${m[2] || '00:00:00'}Z`);
  if (Number.isNaN(d.getTime())) return String(v);
  return m[2] && time ? `${dateTimeFmt.format(d)} UTC` : dateFmt.format(d);
}
const isWhenField = (field) => field.type === 'date' || /(_at|_on|_date)$/.test(field.name);

/** Safe HTML for a value: enums as colored pills, dates in words, the rest as text. */
function cellHtml(ax, field, value, row) {
  if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
  if (field.type === 'enum') return `<span class="pill tone-${toneOf(value)}">${esc(humanize(value))}</span>`;
  if (field.type === 'money') return `<span class="num">${esc(format(ax, field, value, row))}</span>`;
  if (isWhenField(field) && /^\d{4}-\d{2}-\d{2}/.test(String(value))) return `<time datetime="${esc(value)}">${esc(fmtWhen(value, { time: false }))}</time>`;
  return esc(format(ax, field, value, row));
}

function format(ax, field, value, row) {
  if (value === null || value === undefined || value === '') return '—';
  switch (field.type) {
    case 'money': return money.format(value / 100);
    case 'bool': return value ? 'Yes' : 'No';
    case 'enum': return String(value).replace(/_/g, ' ');
    case 'ref': {
      if (field.ref === 'users') {
        const u = store.getUser(value);
        return u ? u.display_name : `#${value}`;
      }
      const target = R.get(ax, field.ref, value);
      return target ? refLabel(R.getDef(field.ref), target) : `#${value}`;
    }
    default: return String(value);
  }
}
