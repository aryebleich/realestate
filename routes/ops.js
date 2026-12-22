'use strict';
// Workspace pages for the operations modules (mounted inside /app, after
// sign-in, with req.ax set). Every page limits data to the properties the
// user manages (admins: all; owners: their own, read-only).

const express = require('express');
const multer = require('multer');
const R = require('../lib/resources');
const store = require('../db');
const accounting = require('../lib/accounting');
const leasing = require('../lib/leasing');
const maintenance = require('../lib/maintenance');
const marketing = require('../lib/marketing');
const insights = require('../lib/insights');
const reports = require('../lib/reports');
const workflows = require('../lib/workflows');
const notify = require('../lib/notify');
const platform = require('../lib/platform');
const aiTools = require('../lib/ai-tools');
const ai = require('../lib/ai');
const jobs = require('../lib/jobs');
const chart = require('../lib/chart');

const { db } = store;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const id = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);
const isStaff = (ax) => ax.isAdmin || ax.roles.has('property_manager');

/** Properties a user manages (admin: all). */
function managedIds(ax) {
  if (ax.isAdmin) return db.prepare('SELECT id FROM properties ORDER BY name').all().map((r) => r.id);
  if (!ax.roles.has('property_manager')) return [];
  return db.prepare('SELECT property_id AS id FROM property_staff WHERE user_id = ?').all(ax.userId).map((r) => r.id);
}
function ownedIds(ax) {
  return db.prepare('SELECT po.property_id AS id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ?').all(ax.userId).map((r) => r.id);
}
const propsList = (ids) => (ids.length ? db.prepare(`SELECT id, name FROM properties WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`).all(...ids) : []);

module.exports = function opsRouter({ siteName = 'Terrastone Realty', publicBaseUrl = '' } = {}) {
  const r = express.Router();
  // A staff role limits these pages by section: without the permission the
  // person is treated as non-staff here (any resident or owner access stays).
  r.use((req, res, next) => {
    const section = require('../lib/roles').sectionForPath(req.path);
    if (section) req.ax = R.gate(req.ax, section, req.method === 'GET' || req.method === 'HEAD' ? 'view' : 'edit');
    next();
  });
  const staffOnly = (req, res, next) => (isStaff(req.ax) ? next() : next('route'));
  const fail = (req, res, err, back) => {
    if (err.status && err.status < 500) {
      res.status(err.status);
      return res.render('ops/message', { title: 'Something needs fixing', message: err.message, errors: err.errors || [err.message], back });
    }
    throw err;
  };
  const wrap = (fn) => (req, res, next) => new Promise((resolve) => resolve(fn(req, res, next))).catch((e) => { try { fail(req, res, e, req.get('referer') || '/app'); } catch (x) { next(x); } });

  r.use((req, res, next) => {
    res.locals.usd = (c) => (c === null || c === undefined ? '—' : usd.format(c / 100));
    res.locals.hubs = hubsFor(req.ax);
    res.locals.unread = notify.unreadCount(req.ax.userId);
    res.locals.aiEnabled = ai.enabled();
    next();
  });

  // ------------------------------------------------------------------ KPIs
  r.get('/dashboard', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const k = reports.kpis(req.ax);
    res.render('ops/dashboard', {
      title: 'Key numbers', k,
      financeChart: { format: 'money', labels: k.finance.map((x) => x.month), series: [{ name: 'Income', values: k.finance.map((x) => x.income) }, { name: 'Expenses', values: k.finance.map((x) => x.expenses) }] },
      woChart: { format: 'count', labels: k.workOrders.map((x) => x.month), series: [{ name: 'Opened', values: k.workOrders.map((x) => x.opened) }, { name: 'Completed', values: k.workOrders.map((x) => x.completed) }] },
      insights: insights.list(reports.propertyIdsFor(req.ax), { isAdmin: req.ax.isAdmin }).slice(0, 8),
    });
  });

  // ------------------------------------------------------------ Accounting
  r.get('/accounting', staffOnly, (req, res) => {
    const ids = managedIds(req.ax);
    const ph = ids.map(() => '?').join(',') || 'NULL';
    res.render('ops/accounting', {
      title: 'Money overview', aging: accounting.arAging({ propertyIds: ids }),
      bills: db.prepare(`SELECT b.*, p.name AS property_name, v.company_name FROM bills b JOIN properties p ON p.id = b.property_id LEFT JOIN vendors v ON v.id = b.vendor_id
        WHERE b.property_id IN (${ph}) AND b.status IN ('draft', 'pending_approval', 'approved') ORDER BY COALESCE(b.due_date, b.bill_date)`).all(...ids),
      banks: R.list(req.ax, 'bank_accounts', { per_page: 50 }).data,
      props: propsList(ids), owners: R.list(req.ax, 'owners', { per_page: 100 }).data, done: req.query.done || '',
      lastJobs: jobs.recent(10).filter((j) => ['post_rent', 'late_fees', 'rent_reminders'].includes(j.job)),
      stripe: platform.stripeEnabled(),
    });
  });

  // Running billing for every property is an admin action; managers get it automatically each day.
  r.post('/accounting/run', staffOnly, wrap(async (req, res) => {
    if (!req.ax.isAdmin) throw Object.assign(new Error('Billing runs automatically every day; only admins run it by hand.'), { status: 403 });
    let msg = '';
    if (req.body.job === 'rent') msg = `${accounting.postRentCharges()} rent charge(s) posted.`;
    else if (req.body.job === 'late') msg = `${accounting.applyLateFees()} late fee(s) applied.`;
    else if (req.body.job === 'reminders') msg = `${jobs.rentReminders()} reminder(s) queued.`;
    res.redirect(303, `/app/accounting?done=${encodeURIComponent(msg)}`);
  }));

  r.get('/leases/:id/ledger', (req, res, next) => {
    const lease = R.get(req.ax, 'leases', id(req.params.id));
    if (!lease) return next();
    const ctx = accounting.leaseContext(lease.id);
    res.render('ops/lease-ledger', {
      title: `Ledger · lease #${lease.id}`, lease, ctx, rows: accounting.leaseLedger(lease.id), balance: accounting.leaseBalance(lease.id),
      canManage: R.manages(req.ax, ctx.property_id), kinds: R.ENUMS.charge_kind, abstracts: R.manages(req.ax, ctx.property_id) ? aiTools.abstractsFor(lease.id) : [],
      signature: leasing.signatureStatus('lease', lease.id), links: req.query.links ? JSON.parse(Buffer.from(String(req.query.links), 'base64url').toString()) : null,
    });
  });
  // Lease terms: rent schedule (escalations, steps, free rent), recurring charges (NNN, CAM...) and critical dates.
  const commercial = require('../lib/commercial');
  const leaseFor = (req) => {
    const lease = R.get(req.ax, 'leases', id(req.params.id));
    return lease ? { lease, ctx: accounting.leaseContext(lease.id) } : null;
  };
  r.get('/leases/:id/terms', (req, res, next) => {
    const found = leaseFor(req);
    if (!found || !(isStaff(req.ax) || req.ax.roles.has('owner'))) return next();
    const { lease, ctx } = found;
    res.render('ops/lease-terms', {
      title: `Lease terms · ${ctx.property_name} unit ${ctx.unit_number}`, lease, ctx, C: commercial,
      schedule: commercial.schedule(lease), recurring: commercial.recurringFor(lease.id), critical: commercial.criticalFor(lease.id),
      monthlyRecurring: commercial.monthlyRecurring(lease.id), canEdit: R.manages(req.ax, ctx.property_id), saved: req.query.saved,
      termsError: typeof req.query.error === 'string' ? req.query.error.slice(0, 200) : '', pr: pctRentView(req, lease, ctx),
    });
  });
  const termsAction = (fn, section = null) => wrap((req, res, next) => {
    const found = leaseFor(req);
    if (!found || !R.manages(req.ax, found.ctx.property_id, section)) return next();
    try { fn(found.lease, req); } catch (err) {
      if (err.status !== 400) throw err;
      return res.redirect(303, `/app/leases/${found.lease.id}/terms?error=${encodeURIComponent(err.message)}#percentage-rent`);
    }
    res.redirect(303, `/app/leases/${found.lease.id}/terms?saved=1${section === 'accounting' ? '#percentage-rent' : ''}`);
  });
  // Percentage rent: terms are part of the lease (leasing); sales reports bill money (accounting).
  const pctRent = require('../lib/percentage-rent');
  function pctRentView(req, lease, ctx) {
    const terms = pctRent.getTerms(lease.id);
    const reports = terms ? pctRent.reportsFor(lease.id) : [];
    const years = [...new Set(reports.map((r) => Number(r.period.slice(0, 4))))].slice(0, 2);
    if (terms && !years.length) years.push(new Date().getUTCFullYear());
    return {
      lib: pctRent, terms, reports, years: terms ? years.map((y) => pctRent.yearSummary(lease, y, terms)) : [],
      show: Boolean(terms) || lease.lease_type === 'percentage', canSales: R.manages(req.ax, ctx.property_id, 'accounting'),
    };
  }
  r.post('/leases/:id/terms/percentage', termsAction((lease, req) => pctRent.saveTerms(lease.id, req.body, req.ax.userId)));
  r.post('/leases/:id/sales', termsAction((lease, req) => pctRent.saveReport(lease, req.body, req.ax.userId), 'accounting'));
  r.post('/leases/:id/terms/steps', termsAction((lease, req) => commercial.addStep(lease.id, req.body, req.ax.userId)));
  r.post('/leases/:id/terms/escalations', termsAction((lease, req) => commercial.addAnnualEscalations(lease, { method: req.body.method === 'amount' ? 'amount' : 'percent', value: req.body.value, every_months: req.body.every_months }, req.ax.userId)));
  r.post('/leases/:id/terms/steps/:sid/delete', termsAction((lease, req) => db.prepare('DELETE FROM lease_rent_steps WHERE id = ? AND lease_id = ? AND applied_at IS NULL').run(id(req.params.sid), lease.id)));
  r.post('/leases/:id/terms/recurring', termsAction((lease, req) => commercial.addRecurring(lease.id, req.body, req.ax.userId)));
  r.post('/leases/:id/terms/recurring/:rid/:state(stop|resume)', termsAction((lease, req) => {
    if (db.prepare('SELECT 1 FROM lease_recurring_charges WHERE id = ? AND lease_id = ?').get(id(req.params.rid), lease.id)) commercial.setRecurringActive(id(req.params.rid), req.params.state === 'resume');
  }));
  r.post('/leases/:id/terms/dates', termsAction((lease, req) => commercial.addCriticalDate(lease.id, req.body, req.ax.userId)));
  r.post('/leases/:id/terms/dates/:did/:state(done|waived|open)', termsAction((lease, req) => {
    if (db.prepare('SELECT 1 FROM lease_critical_dates WHERE id = ? AND lease_id = ?').get(id(req.params.did), lease.id)) commercial.setCriticalStatus(id(req.params.did), req.params.state);
  }));
  r.post('/leases/:id/charges', wrap((req, res, next) => {
    const lease = R.get(req.ax, 'leases', id(req.params.id));
    if (!lease) return next();
    R.create(req.ax, 'charges', { lease_id: lease.id, kind: req.body.kind, amount_cents: req.body.amount, due_date: req.body.due_date, description: req.body.description || '' }, { source: 'form' });
    res.redirect(303, `/app/leases/${lease.id}/ledger`);
  }));
  r.post('/charges/:id/void', wrap((req, res, next) => {
    const c = R.get(req.ax, 'charges', id(req.params.id));
    if (!c || !R.manages(req.ax, R.getDef('charges').propertyOf(c))) return next();
    accounting.voidCharge(c.id, req.ax.userId);
    res.redirect(303, `/app/leases/${c.lease_id}/ledger`);
  }));
  r.post('/leases/:id/sign', wrap((req, res, next) => {
    const lease = R.get(req.ax, 'leases', id(req.params.id));
    if (!lease || !R.manages(req.ax, accounting.leaseContext(lease.id).property_id)) return next();
    const out = leasing.requestSignatures(lease.id, req.ax, { siteName });
    for (const l of out.links) require('../lib/mailer').queue({ to: l.email, kind: 'signature_request', subject: `Please sign: lease for ${accounting.leaseContext(lease.id).property_name}`, body: `Hi ${l.name},\n\nYour lease is ready to review and sign:\n${publicBaseUrl}/sign/${l.token}\n\nThe link is personal; do not forward it.` });
    const links = Buffer.from(JSON.stringify(out.links.map((l) => ({ name: l.name, role: l.role, url: `${publicBaseUrl}/sign/${l.token}` })))).toString('base64url');
    res.redirect(303, `/app/leases/${lease.id}/ledger?links=${links}`);
  }));
  // Security deposit statements (lib/deposits): deductions, finalize, refund paid, void. Accounting section.
  const depositFor = (req) => {
    const st = R.get(req.ax, 'deposit_statements', id(req.params.id));
    if (!st) return null;
    if (!R.manages(req.ax, R.getDef('deposit_statements').propertyOf(st), 'accounting')) throw Object.assign(new Error('You cannot change deposit returns at this property.'), { status: 403 });
    return st;
  };
  const depositBack = (res, sid, done) => res.redirect(303, `/app/deposit_statements/${sid}?done=${done}`);
  r.post('/deposit_statements/:id/deductions', wrap((req, res, next) => {
    const st = depositFor(req); if (!st) return next();
    const D = require('../lib/deposits');
    const itemId = Number(req.body.inspection_item_id) || null;
    if (itemId && !D.suggestions(st).some((s) => s.id === itemId)) throw Object.assign(new Error('That inspection item is not on this move-out inspection.'), { status: 400 });
    D.addDeduction(st.id, { description: req.body.description, amount_cents: R.dollarsToCents(req.body.amount), inspection_item_id: itemId });
    depositBack(res, st.id, 'added');
  }));
  r.post('/deposit_statements/:id/deductions/:did/remove', wrap((req, res, next) => {
    const st = depositFor(req); if (!st) return next();
    require('../lib/deposits').removeDeduction(st.id, id(req.params.did));
    depositBack(res, st.id, 'removed');
  }));
  r.post('/deposit_statements/:id/:act(finalize|refund|void)', wrap((req, res, next) => {
    const st = depositFor(req); if (!st) return next();
    const D = require('../lib/deposits');
    const act = req.params.act;
    if (act === 'finalize') D.finalize(st.id, req.ax.userId);
    else if (act === 'refund') D.payRefund(st.id, { paid_on: req.body.paid_on, method: req.body.method, reference: req.body.reference }, req.ax.userId);
    else D.voidStatement(st.id, req.ax.userId);
    depositBack(res, st.id, act === 'finalize' ? 'final' : act);
  }));
  // Move-out notices (lib/move-out): leasing staff acknowledge or record a withdrawal.
  r.post('/move_out_notices/:id/:act(acknowledge|withdraw)', wrap((req, res, next) => {
    const n = R.get(req.ax, 'move_out_notices', id(req.params.id)); if (!n) return next();
    const MO = require('../lib/move-out');
    if (req.params.act === 'acknowledge') MO.acknowledge(req.ax, n.id, { set_end_date: req.body.set_end_date === '1', staff_note: req.body.staff_note });
    else MO.withdraw(req.ax, n.id);
    res.redirect(303, `/app/move_out_notices/${n.id}?done=${req.params.act}`);
  }));
  // Move-in checklist (lib/move-in): leasing section; the page reads, managers change.
  const moveInLease = (req, manage) => {
    const found = leaseFor(req);
    if (!found) return null;
    const can = R.manages(req.ax, found.ctx.property_id, 'leasing');
    if (manage ? !can : !(can || isStaff(req.ax))) return null;
    return { ...found, can };
  };
  r.get('/leases/:id/move-in', (req, res, next) => {
    const f = moveInLease(req, false); if (!f) return next();
    const MI = require('../lib/move-in');
    res.render('ops/lease-move-in', { title: `Move-in · ${f.ctx.property_name} unit ${f.ctx.unit_number}`, c: MI.check(f.lease.id), canEdit: f.can, note: MI.LEGAL_NOTE,
      done: typeof req.query.done === 'string' ? req.query.done : '', error: typeof req.query.error === 'string' ? req.query.error.slice(0, 400) : '' });
  });
  const moveInAct = (fn, done) => (req, res, next) => {
    const f = moveInLease(req, true); if (!f) return next();
    const back = (q) => res.redirect(303, `/app/leases/${f.lease.id}/move-in?${q}`);
    try { fn(f, req); back(`done=${done}`); } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      back(`error=${encodeURIComponent(e.message.slice(0, 400))}`);
    }
  };
  r.post('/leases/:id/move-in', moveInAct((f, req) => require('../lib/move-in').save(f.lease.id, req.body, req.ax.userId), 'saved'));
  r.post('/leases/:id/move-in/inspection', moveInAct((f, req) => require('../lib/move-in').scheduleInspection(req.ax, f.lease.id), 'inspection'));
  r.post('/leases/:id/move-in/complete', moveInAct((f, req) => require('../lib/move-in').complete(f.lease.id, { moved_in_on: req.body.moved_in_on, anyway: req.body.anyway === '1' }, req.ax.userId), 'moved_in'));
  r.post('/leases/:id/move-in/reopen', moveInAct((f, req) => require('../lib/move-in').reopen(f.lease.id, req.ax.userId), 'reopened'));
  // Lease renewal offers (lib/renewals): send, record the answer, withdraw.
  r.post('/lease_renewals/:id/:act(send|accept|decline|withdraw)', wrap((req, res, next) => {
    const RN = require('../lib/renewals');
    const rid = id(req.params.id);
    const note = String(req.body.note || '');
    const out = req.params.act === 'send' ? RN.send(req.ax, rid) : req.params.act === 'accept' ? RN.accept(req.ax, rid, { note })
      : req.params.act === 'decline' ? RN.decline(req.ax, rid, { note }) : RN.withdraw(req.ax, rid);
    if (!out) return next();
    res.redirect(303, `/app/lease_renewals/${rid}?done=${req.params.act}`);
  }));
  r.post('/leases/:id/abstract', upload.single('file'), wrap(async (req, res, next) => {
    const lease = R.get(req.ax, 'leases', id(req.params.id));
    if (!lease || !R.manages(req.ax, accounting.leaseContext(lease.id).property_id)) return next();
    if (!req.file) throw Object.assign(new Error('Choose the signed lease file.'), { status: 400 });
    await aiTools.abstractLease({ file: req.file, leaseId: lease.id, ax: req.ax });
    res.redirect(303, `/app/leases/${lease.id}/ledger#abstract`);
  }));
  r.post('/lease-abstracts/:id/review', wrap((req, res, next) => {
    const a = db.prepare('SELECT * FROM lease_abstracts WHERE id = ?').get(id(req.params.id));
    if (!a || !R.manages(req.ax, accounting.leaseContext(a.lease_id).property_id)) return next();
    db.prepare("UPDATE lease_abstracts SET reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(req.ax.userId, a.id);
    res.redirect(303, `/app/leases/${a.lease_id}/ledger#abstract`);
  }));
  r.get('/attachments/:id', (req, res, next) => {
    const a = db.prepare('SELECT * FROM attachments WHERE id = ?').get(id(req.params.id));
    if (!a) return next();
    const ownsOrManages = (pid) => R.manages(req.ax, pid) || require('../lib/reports').propertyIdsFor(req.ax).includes(pid);
    const allowed = (a.entity_type === 'property' && R.get(req.ax, 'properties', a.entity_id) && ownsOrManages(a.entity_id)) || (a.entity_type === 'bill' && R.get(req.ax, 'bills', a.entity_id)) || (a.entity_type === 'lease' && R.get(req.ax, 'leases', a.entity_id) && (a.visibility === 'shared' || R.manages(req.ax, accounting.leaseContext(a.entity_id).property_id)));
    if (!allowed) return next();
    res.set('Content-Disposition', `inline; filename="${a.original_name.replace(/[^\w.-]/g, '_')}"`).type(a.mime_type).sendFile(aiTools.attachmentPath(a));
  });

  // Property documents (deed, insurance policy, tax bill, HOA rules...): managers upload, managers and owners read.
  // Year-end CAM / operating expense reconciliation for a property (accounting section).
  const cam = require('../lib/cam');
  const camYear = (v) => (/^\d{4}$/.test(String(v || '')) ? Number(v) : new Date().getUTCFullYear() - 1);
  r.get('/properties/:id/cam', wrap((req, res, next) => {
    const p = R.get(req.ax, 'properties', id(req.params.id));
    if (!p || !(isStaff(req.ax) || req.ax.isAdmin || req.ax.roles.has('owner'))) return next();
    const year = camYear(req.query.year);
    res.render('ops/cam', {
      title: `CAM reconciliation ${year} · ${p.name}`, p, v: cam.view(p.id, year), cam,
      canEdit: R.manages(req.ax, p.id, 'accounting'), saved: req.query.saved, error: typeof req.query.error === 'string' ? req.query.error.slice(0, 200) : '',
    });
  }));
  const camAction = (fn) => wrap((req, res, next) => {
    const p = R.get(req.ax, 'properties', id(req.params.id));
    const year = /^\d{4}$/.test(req.params.year) ? Number(req.params.year) : null;
    if (!p || !year || !R.manages(req.ax, p.id, 'accounting')) return next();
    try { fn(p, year, req); } catch (err) {
      if (err.status !== 400) throw err;
      return res.redirect(303, `/app/properties/${p.id}/cam?year=${year}&error=${encodeURIComponent(err.message)}`);
    }
    res.redirect(303, `/app/properties/${p.id}/cam?year=${year}&saved=1`);
  });
  r.post('/properties/:id/cam/:year/save', camAction((p, year, req) => cam.saveDraft(p.id, year, req.body, req.ax.userId)));
  r.post('/properties/:id/cam/:year/post', camAction((p, year, req) => {
    if (req.body.recalc !== '0') cam.saveDraft(p.id, year, req.body, req.ax.userId);
    cam.post(p.id, year, { due_date: req.body.due_date }, req.ax.userId);
  }));
  r.post('/properties/:id/cam/:year/unpost', camAction((p, year, req) => cam.unpost(p.id, year, req.ax.userId)));

  r.post('/properties/:id/documents', upload.single('file'), wrap((req, res, next) => {
    const p = R.get(req.ax, 'properties', id(req.params.id));
    if (!p || !R.manages(req.ax, p.id)) return next();
    if (!req.file) throw Object.assign(new Error('Choose a file to upload.'), { status: 400 });
    const title = String(req.body.title || '').trim() || req.file.originalname;
    aiTools.saveAttachment({ entityType: 'property', entityId: p.id, file: req.file, userId: req.ax.userId, title });
    res.redirect(303, `/app/properties/${p.id}?tab=documents`);
  }));
  r.post('/properties/:id/documents/:aid/delete', wrap((req, res, next) => {
    const p = R.get(req.ax, 'properties', id(req.params.id));
    if (!p || !R.manages(req.ax, p.id)) return next();
    const a = db.prepare("SELECT * FROM attachments WHERE id = ? AND entity_type = 'property' AND entity_id = ?").get(id(req.params.aid), p.id);
    if (!a) return next();
    db.prepare('DELETE FROM attachments WHERE id = ?').run(a.id);
    try { require('fs').unlinkSync(aiTools.attachmentPath(a)); } catch { /* already gone */ }
    res.redirect(303, `/app/properties/${p.id}?tab=documents`);
  }));

  // Bills: workflow actions
  r.post('/bills/:id/:action(submit|approve|reject|pay|void)', wrap((req, res, next) => {
    const bill = R.get(req.ax, 'bills', id(req.params.id));
    if (!bill || !R.manages(req.ax, bill.property_id)) return next();
    const a = req.params.action;
    if (a === 'submit') accounting.submitBill(bill.id, req.ax);
    else if (a === 'pay') accounting.payBill(bill.id, { paid_on: req.body.paid_on || accounting.today(), method: req.body.method || 'ach', reference: req.body.reference || '' }, req.ax);
    else if (a === 'void') accounting.voidBill(bill.id, req.ax);
    else {
      const ap = db.prepare("SELECT * FROM approvals WHERE entity_type = 'bill' AND entity_id = ? AND status = 'pending' ORDER BY id").all(bill.id).find((x) => workflows.canDecide(req.ax, x));
      if (!ap) throw Object.assign(new Error('There is no approval waiting for you on this bill.'), { status: 403 });
      workflows.decide(ap.id, req.ax, a === 'approve', req.body.note || '');
    }
    res.redirect(303, `/app/bills/${bill.id}`);
  }));
  r.post('/bills/extract', staffOnly, upload.single('file'), wrap(async (req, res) => {
    const pid = id(req.body.property_id);
    if (!pid || !R.manages(req.ax, pid)) throw Object.assign(new Error('Choose a property you manage.'), { status: 400 });
    if (!req.file) throw Object.assign(new Error('Choose the invoice file.'), { status: 400 });
    const out = await aiTools.extractInvoice({ file: req.file, propertyId: pid, ax: req.ax });
    res.redirect(303, `/app/bills/${out.billId}?saved=1`);
  }));

  r.get('/approvals', (req, res) => {
    const rows = workflows.pendingFor(req.ax).map((a) => ({ ...a, bill: a.entity_type === 'bill' ? accounting.getBill(a.entity_id) : null }));
    res.render('ops/approvals', { title: 'Waiting for approval', rows });
  });
  r.post('/approvals/:id', wrap((req, res, next) => {
    const out = workflows.decide(id(req.params.id), req.ax, req.body.decision === 'approve', req.body.note || '');
    if (!out) return next();
    res.redirect(303, '/app/approvals');
  }));

  // Statements
  r.get('/accounting/statements', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const ids = reports.propertyIdsFor(req.ax);
    const y = new Date().getUTCFullYear();
    const pick = id(req.query.property_id);
    const sel = pick && ids.includes(pick) ? [pick] : ids;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : `${y}-01-01`;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : accounting.today();
    const year = Number.parseInt(req.query.year, 10) || y;
    const cash = accounting.cashFlow({ propertyIds: sel, from, to });
    if (req.query.format === 'csv' && req.query.report === 'cashflow') {
      const lines = [['Section', 'Account', 'Amount']];
      lines.push(['', 'Opening cash', (cash.opening_cents / 100).toFixed(2)]);
      for (const k of ['operating', 'investing', 'financing']) {
        for (const r of cash.sections[k]) lines.push([k, `${r.code} ${r.name}`, (r.amount_cents / 100).toFixed(2)]);
        lines.push([k, `Net cash from ${k} activities`, (cash.totals[k] / 100).toFixed(2)]);
      }
      lines.push(['', 'Net change in cash', (cash.net_change_cents / 100).toFixed(2)], ['', 'Closing cash', (cash.closing_cents / 100).toFixed(2)]);
      return res.type('text/csv').set('Content-Disposition', `attachment; filename="cash-flow-${from}-to-${to}.csv"`).send(lines.map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
    }
    res.render('ops/statements', {
      title: 'Profit & loss and cash flow', props: propsList(ids), pick, from, to, year, cash,
      income: accounting.incomeStatement({ propertyIds: sel, from, to }),
      trial: accounting.trialBalance({ propertyIds: sel, asOf: to }),
      budget: pick && ids.includes(pick) ? accounting.budgetVsActual(pick, year) : null,
    });
  });
  // Recurring charges review (lib/recurring-review): rent and every recurring charge, next posting, problems.
  r.get('/accounting/recurring', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const RR = require('../lib/recurring-review');
    const ids = reports.propertyIdsFor(req.ax);
    const pick = id(req.query.property_id);
    const sel = pick && ids.includes(pick) ? [pick] : ids;
    const all = RR.review(sel);
    const cat = String(req.query.category || '');
    const prob = RR.PROBLEMS[req.query.problem] ? req.query.problem : (req.query.problem === 'any' ? 'any' : '');
    const rows = all.rows.filter((r) => (!cat || r.category === cat) && (!prob || (prob === 'any' ? r.problems.length : r.problems.includes(prob))));
    if (req.query.format === 'csv') return res.type('text/csv').set('Content-Disposition', 'attachment; filename="recurring-charges.csv"').send(require('../lib/books').csv(RR.csvRows(rows)));
    const canChange = new Set(sel.filter((pid) => R.manages(req.ax, pid, 'leasing') || R.manages(req.ax, pid, 'accounting')));
    res.render('ops/recurring', { title: 'Recurring charges', RR, all, rows, props: propsList(ids), pick, cat, prob, canChange,
      cats: [['rent', 'Rent'], ...commercial.CATEGORIES.map((c) => [c, commercial.CATEGORY_LABEL[c]])], done: ({ stop: 'Charge stopped: it will not post again.', resume: 'Charge resumed.' })[req.query.done] || '' });
  });
  r.post('/accounting/recurring/:rid/:state(stop|resume)', (req, res, next) => {
    const rc = db.prepare('SELECT rc.*, u.property_id FROM lease_recurring_charges rc JOIN leases l ON l.id = rc.lease_id JOIN units u ON u.id = l.unit_id WHERE rc.id = ?').get(id(req.params.rid));
    if (!rc || !reports.propertyIdsFor(req.ax).includes(rc.property_id)) return next();
    if (!R.manages(req.ax, rc.property_id, 'leasing') && !R.manages(req.ax, rc.property_id, 'accounting')) return res.status(403).send('You cannot change charges at this property.');
    commercial.setRecurringActive(rc.id, req.params.state === 'resume');
    const back = typeof req.body.back === 'string' && req.body.back.startsWith('?') ? req.body.back.slice(0, 300) : '';
    res.redirect(303, `/app/accounting/recurring${back ? `${back}&` : '?'}done=${req.params.state}`);
  });
  // Separate books per legal entity (lib/books): overview, one entity's statements, CSV exports.
  const booksDates = (q) => {
    const B = require('../lib/books');
    const to = B.isDate(q.to) ? q.to : B.today();
    const from = B.isDate(q.from) && q.from <= to ? q.from : `${to.slice(0, 4)}-01-01`;
    return { from, to };
  };
  r.get('/accounting/books', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const B = require('../lib/books');
    const d = booksDates(req.query);
    const ov = B.overview(req.ax, reports.propertyIdsFor(req.ax), d);
    if (req.query.format === 'csv') {
      const rows = [['Books', 'Currency', 'Properties', 'Income', 'Expenses', 'Net income', 'Assets', 'Liabilities', 'Equity']];
      const line = (name, cur, n, st) => rows.push([name, cur, n, ...[st.income.total_income_cents, st.income.total_expenses_cents, st.income.net_cents, st.balance.total_assets_cents, st.balance.total_liabilities_cents, st.balance.total_equity_cents].map(B.amt)]);
      for (const x of ov.rows) line(x.owner.name, x.currency, x.props.length, x.st);
      if (ov.unassigned) line('Not assigned', 'USD', ov.unassigned.props.length, ov.unassigned.st);
      return res.type('text/csv').set('Content-Disposition', `attachment; filename="books-by-entity-${d.from}-to-${d.to}.csv"`).send(B.csv(rows));
    }
    res.render('ops/books', { title: 'Books by entity', ov, ...d, money: B.money, note: B.TAX_NOTE, isAdmin: req.ax.isAdmin });
  });
  const loadBook = (req, d, consolidated) => {
    const B = require('../lib/books');
    const bk = req.params.key === 'unassigned' ? (req.ax.isAdmin ? B.unassignedBooks(d) : null)
      : B.entityBooks(id(req.params.key), reports.propertyIdsFor(req.ax), { ...d, consolidated });
    if (!bk) return null;
    return Object.assign(bk, { name: bk.owner ? bk.owner.name : 'Not assigned', slug: `${bk.owner ? `entity-${bk.owner.id}` : 'unassigned'}${consolidated ? '-consolidated' : ''}` });
  };
  // Files for QuickBooks Online and Xero (lib/acct-export): the page, then a POST that downloads and records the export.
  r.get('/accounting/books/:key(\\d+|unassigned)/export', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const X = require('../lib/acct-export');
    const d = booksDates(req.query);
    const consolidated = req.query.consolidated === '1';
    const bk = loadBook(req, d, consolidated); if (!bk) return next();
    const target = X.TARGETS[req.query.target] ? req.query.target : 'qbo';
    res.render('ops/books-export', { title: `Export · ${bk.name}`, bk, ...d, consolidated, key: req.params.key, target, X,
      entryCount: X.entries(bk.scope, d).length, overlaps: X.overlaps(bk.slug, target, d), history: X.history(bk.slug),
      preview: X.journalRows(target, bk.scope, d).rows.slice(0, 7), money: (c) => require('../lib/books').money(c, bk.currency), live: syncLive(req, bk, target, consolidated) });
  });
  r.post('/accounting/books/:key(\\d+|unassigned)/export', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const X = require('../lib/acct-export');
    const d = booksDates(req.body);
    const consolidated = req.body.consolidated === '1';
    const bk = loadBook(req, d, consolidated); if (!bk) return next();
    const back = (msg) => res.redirect(303, `/app/accounting/books/${req.params.key}/export?${new URLSearchParams({ ...d, target: req.body.target || 'qbo', ...(consolidated ? { consolidated: '1' } : {}), error: msg })}`);
    if (req.body.kind === 'journal' && X.overlaps(bk.slug, req.body.target, d).length && req.body.again !== '1') return back('Some of these entries were exported before. Tick "Export them again" if you are sure, or change the dates.');
    try {
      const out = X.exportFile({ bookKey: bk.slug, name: bk.name, scope: bk.scope, target: req.body.target, kind: req.body.kind, ...d, userId: req.ax.userId });
      res.type('text/csv').set('Content-Disposition', `attachment; filename="${out.file}"`).send(out.csv);
    } catch (e) {
      if (e.status === 400) return back(e.message);
      next(e);
    }
  });
  // Live sync to QuickBooks Online (lib/qbo) and Xero (lib/xero): one connection per entity's books and program.
  const SYNC = { qbo: () => require('../lib/qbo'), xero: () => require('../lib/xero') };
  const syncOwner = (req) => {
    const o = db.prepare('SELECT * FROM owners WHERE id = ?').get(id(req.params.oid));
    if (!o) return null;
    const props = db.prepare('SELECT id FROM properties WHERE books_owner_id = ?').all(o.id).map((p) => p.id);
    const can = req.ax.isAdmin || (props.length > 0 && props.every((pid) => R.manages(req.ax, pid, 'accounting')));
    return { owner: o, can };
  };
  function syncLive(req, bk, target, consolidated) {
    if (!SYNC[target] || !bk.owner || consolidated) return null;
    const Q = SYNC[target]();
    req.params.oid = String(bk.owner.id);
    const x = syncOwner(req);
    const c = Q.forOwner(bk.owner.id);
    const map = c && c.status !== 'linking' ? Q.mapping(c) : [];
    return { P: Q.provider, on: Q.enabled(), can: x && x.can, c, counts: c && c.status !== 'linking' ? Q.counts(c) : null, map, unmatched: map.filter((m) => m.used && !m.match).length,
      remote: c ? Q.offered(c) : [], failures: c ? Q.failures(c) : [],
      msg: typeof req.query.sync_msg === 'string' ? req.query.sync_msg.slice(0, 300) : '', error: typeof req.query.sync_error === 'string' ? req.query.sync_error.slice(0, 300) : '' };
  }
  const syncRedirect = (prov) => `${publicBaseUrl}/app/accounting/sync/${prov}/callback`;
  const syncBack = (res, prov, oid, q) => res.redirect(303, `/app/accounting/books/${oid}/export?target=${prov}&${q}#live-sync`);
  r.post('/accounting/books/:oid(\\d+)/:prov(qbo|xero)/:act(connect|sync|refresh|disconnect|start|map)', async (req, res, next) => {
    const prov = req.params.prov; const Q = SYNC[prov](); const L = Q.provider.label;
    const x = syncOwner(req); if (!x) return next();
    if (!x.can) return res.status(403).send(`Only people who manage the money of every property in these books can change the ${L} connection.`);
    const act = req.params.act;
    try {
      if (act === 'connect') return res.redirect(303, Q.startLink(x.owner.id, { userId: req.ax.userId, redirectUri: syncRedirect(prov) }).url);
      const c = Q.forOwner(x.owner.id); if (!c) return syncBack(res, prov, x.owner.id, `sync_error=${encodeURIComponent(`Connect ${L} first.`)}`);
      let msg = '';
      if (act === 'sync') { const o = await Q.sync(c); msg = `Sent ${o.sent}${o.failed ? `, ${o.failed} failed` : ''}${o.waiting_for_accounts ? `, ${o.waiting_for_accounts} waiting for accounts to be matched` : ''}${o.stopped ? `. ${o.stopped}` : ''}.`; }
      else if (act === 'refresh') { const o = await Q.refreshAccounts(c); msg = `Read ${o.accounts} ${L} accounts; matched ${o.matched} more.`; }
      else if (act === 'disconnect') { await Q.disconnect(c); msg = `Disconnected. Entries already sent stay in ${L}.`; }
      else if (act === 'start') { Q.setStart(c, req.body.start_on); msg = 'Start date saved.'; }
      else { Q.setMatch(c, id(req.body.gl_account_id), req.body.remote_id || ''); msg = 'Account match saved.'; }
      syncBack(res, prov, x.owner.id, `sync_msg=${encodeURIComponent(msg)}`);
    } catch (e) {
      if (!e.status || e.status >= 500 && e.status !== 502) return next(e);
      syncBack(res, prov, x.owner.id, `sync_error=${encodeURIComponent(String(e.message).slice(0, 300))}`);
    }
  });
  r.get('/accounting/sync/:prov(qbo|xero)/callback', async (req, res, next) => {
    const prov = req.params.prov; const Q = SYNC[prov](); const L = Q.provider.label;
    const pend = typeof req.query.state === 'string' ? db.prepare('SELECT * FROM accounting_connections WHERE provider = ? AND oauth_state = ?').get(prov, req.query.state) : null;
    if (!pend) return res.status(400).send(`This ${L} sign-in has expired or was not started here. Start again from the books page.`);
    req.params.oid = String(pend.owner_id);
    const x = syncOwner(req);
    if (!x || !x.can) return res.status(403).send('You cannot connect these books.');
    if (req.query.error) return syncBack(res, prov, pend.owner_id, `sync_error=${encodeURIComponent(`${L} sign-in was cancelled.`)}`);
    try {
      await Q.finishLink({ state: req.query.state, code: req.query.code, query: req.query, redirectUri: syncRedirect(prov) });
      syncBack(res, prov, pend.owner_id, `sync_msg=${encodeURIComponent('Connected. Check the account matches, then press Sync now.')}`);
    } catch (e) {
      if (!e.status || e.status >= 500 && e.status !== 502) return next(e);
      syncBack(res, prov, pend.owner_id, `sync_error=${encodeURIComponent(String(e.message).slice(0, 300))}`);
    }
  });
  r.get('/accounting/books/:key(\\d+|unassigned)', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const B = require('../lib/books');
    const d = booksDates(req.query);
    const consolidated = req.query.consolidated === '1';
    const bk = loadBook(req, d, consolidated); if (!bk) return next();
    const { name, slug } = bk;
    const report = String(req.query.report || '');
    if (req.query.format === 'csv' && ['pl', 'bs', 'trial', 'gl'].includes(report)) {
      const st = bk.st; let rows;
      if (report === 'pl') {
        rows = [['Section', 'Account', 'Amount']];
        for (const r of st.income.income) rows.push(['Income', `${r.code} ${r.name}`, B.amt(r.amount_cents)]);
        rows.push(['Income', 'Total income', B.amt(st.income.total_income_cents)]);
        for (const r of st.income.expenses) rows.push(['Expenses', `${r.code} ${r.name}`, B.amt(r.amount_cents)]);
        rows.push(['Expenses', 'Total expenses', B.amt(st.income.total_expenses_cents)], ['', 'Net income', B.amt(st.income.net_cents)]);
      } else if (report === 'bs') {
        const b = st.balance;
        rows = [['Section', 'Account', 'Amount']];
        for (const r of b.assets) rows.push(['Assets', `${r.code} ${r.name}`, B.amt(r.amount_cents)]);
        rows.push(['Assets', 'Total assets', B.amt(b.total_assets_cents)]);
        for (const r of b.liabilities) rows.push(['Liabilities', `${r.code} ${r.name}`, B.amt(r.amount_cents)]);
        rows.push(['Liabilities', 'Total liabilities', B.amt(b.total_liabilities_cents)]);
        for (const r of b.equity) rows.push(['Equity', `${r.code} ${r.name}`, B.amt(r.amount_cents)]);
        rows.push(['Equity', 'Retained earnings (earlier years)', B.amt(b.retained_cents)], ['Equity', 'Earnings this year', B.amt(b.current_cents)], ['Equity', 'Total equity', B.amt(b.total_equity_cents)]);
      } else if (report === 'trial') {
        rows = [['Code', 'Account', 'Type', 'Debits', 'Credits']];
        for (const r of st.trial.rows) rows.push([r.code, r.name, r.type, B.amt(r.debits), B.amt(r.credits)]);
        rows.push(['', 'Totals', '', B.amt(st.trial.debits), B.amt(st.trial.credits)]);
      } else {
        rows = [['Date', 'Entry', 'Entry memo', 'Source', 'Code', 'Account', 'Property', 'Debit', 'Credit', 'Line memo']];
        for (const l of B.generalLedger(bk.scope, d)) rows.push([l.entry_date, l.entry_id, l.entry_memo, l.source_type, l.code, l.account, l.property || '', B.amt(l.debit_cents), B.amt(l.credit_cents), l.memo]);
      }
      return res.type('text/csv').set('Content-Disposition', `attachment; filename="${slug}-${report}-${d.from}-to-${d.to}.csv"`).send(B.csv(rows));
    }
    res.render('ops/books-entity', { title: `Books · ${name}`, bk, name, ...d, consolidated, money: (c) => B.money(c, bk.currency), note: B.TAX_NOTE, key: req.params.key });
  });
  r.get('/accounting/owner-statement', (req, res, next) => {
    const ownersVisible = R.list(req.ax, 'owners', { per_page: 100 }).data;
    if (!ownersVisible.length) return next('route');
    const ownerId = id(req.query.owner_id) || ownersVisible[0].id;
    if (!ownersVisible.some((o) => o.id === ownerId)) return next();
    const d = new Date();
    const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const st = accounting.ownerStatement(ownerId, period);
    if (req.query.format === 'csv') {
      const lines = [['Property', 'Ownership %', 'Receipts', 'Expenses', 'Management fee', 'Owner share', 'Reserve', 'Suggested distribution', 'Distributed']];
      for (const p of st.properties) lines.push([p.property.name, p.property.ownership_pct, ...[p.receipts_cents, p.expenses_cents, p.management_fee_cents, p.owner_share_cents, p.reserve_cents, p.suggested_distribution_cents, p.distributed_cents].map((c) => (c / 100).toFixed(2))]);
      return res.type('text/csv').set('Content-Disposition', `attachment; filename="owner-statement-${ownerId}-${period}.csv"`).send(lines.map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
    }
    res.render('ops/owner-statement', {
      title: `Owner statement · ${st.owner.name} · ${period}`, st, owners: ownersVisible, ownerId, period, canPay: isStaff(req.ax),
      canContribute: st.properties.filter((p) => R.manages(req.ax, p.property.id, 'accounting')).map((p) => p.property),
      methods: accounting.CONTRIB_METHODS, today: accounting.today(), error: typeof req.query.error === 'string' ? req.query.error.slice(0, 300) : '',
    });
  });
  r.post('/accounting/distributions', staffOnly, wrap((req, res) => {
    const ownerId = id(req.body.owner_id), pid = id(req.body.property_id);
    if (!pid || !R.manages(req.ax, pid) || !R.get(req.ax, 'owners', ownerId)) throw Object.assign(new Error('Choose an owner of a property you manage.'), { status: 403 });
    accounting.recordDistribution({ ownerId, propertyId: pid, period: String(req.body.period), amount_cents: R.dollarsToCents(req.body.amount), feeCents: Number(req.body.fee_cents) || 0 }, req.ax);
    res.redirect(303, `/app/accounting/owner-statement?owner_id=${ownerId}&period=${encodeURIComponent(req.body.period)}`);
  }));
  // Owner contributions: money an owner puts into a property (accounting staff of that property).
  const contribBack = (res, ownerId, period, q = '') => res.redirect(303, `/app/accounting/owner-statement?owner_id=${ownerId}&period=${encodeURIComponent(period)}${q}#contributions`);
  r.post('/accounting/contributions', staffOnly, wrap((req, res) => {
    const ownerId = id(req.body.owner_id), pid = id(req.body.property_id);
    const period = /^\d{4}-\d{2}$/.test(req.body.period || '') ? req.body.period : String(req.body.received_on || '').slice(0, 7);
    if (!pid || !R.manages(req.ax, pid, 'accounting') || !R.get(req.ax, 'owners', ownerId)) throw Object.assign(new Error('Choose an owner of a property whose accounting you manage.'), { status: 403 });
    try {
      accounting.recordContribution({ owner_id: ownerId, property_id: pid, amount_cents: R.dollarsToCents(req.body.amount), received_on: String(req.body.received_on || accounting.today()), method: String(req.body.method || 'ach'), reference: String(req.body.reference || ''), purpose: String(req.body.purpose || '') }, req.ax.userId);
    } catch (err) {
      if (err.status !== 400) throw err;
      return contribBack(res, ownerId, period, `&error=${encodeURIComponent(err.message)}`);
    }
    contribBack(res, ownerId, period);
  }));
  r.post('/accounting/contributions/:cid/void', staffOnly, wrap((req, res, next) => {
    const c = db.prepare('SELECT * FROM owner_contributions WHERE id = ?').get(id(req.params.cid));
    if (!c || !R.manages(req.ax, c.property_id, 'accounting')) return next();
    accounting.voidContribution(c.id, req.ax.userId);
    contribBack(res, c.owner_id, /^\d{4}-\d{2}$/.test(req.body.period || '') ? req.body.period : c.received_on.slice(0, 7));
  }));

  // Chart of accounts: tree with balances, add, turn off and on, delete unused, CSV export and import.
  const chartBack = (res, q = '') => res.redirect(303, `/app/accounting/chart${q ? `?${q}` : ''}`);
  const chartMsg = (k, v) => `${k}=${encodeURIComponent(String(v).slice(0, 1500))}`;
  r.get('/accounting/chart', (req, res, next) => {
    if (!chart.canView(req.ax)) return next('route');
    if (req.query.format === 'csv') {
      return res.type('text/csv').set('Content-Disposition', 'attachment; filename="chart-of-accounts.csv"').send(chart.toCsv());
    }
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(req.query.as_of || '') ? req.query.as_of : accounting.today();
    const showOff = req.query.inactive === '1';
    const propertyIds = req.ax.isAdmin ? null : reports.propertyIdsFor(req.ax);
    const groups = chart.grouped({ propertyIds, asOf, includeInactive: true })
      .map((g) => ({ ...g, rows: showOff ? g.rows : g.rows.filter((a) => a.active) }));
    const inactiveCount = db.prepare('SELECT COUNT(*) AS n FROM gl_accounts WHERE active = 0').get().n;
    res.render('ops/chart', {
      title: 'Money categories', groups, asOf, showOff, inactiveCount, canManage: chart.canManage(req.ax), allProps: !propertyIds,
      parents: db.prepare('SELECT id, code, name, type FROM gl_accounts WHERE active = 1 ORDER BY code').all(),
      types: chart.TYPES, typeLabel: chart.TYPE_LABEL,
      done: typeof req.query.done === 'string' ? req.query.done.slice(0, 300) : '',
      error: typeof req.query.error === 'string' ? req.query.error.slice(0, 1500) : '',
      form: req.query.error && typeof req.query.f === 'string' ? (() => { try { return JSON.parse(req.query.f); } catch { return {}; } })() : {},
    });
  });
  const manageChart = (req, res, next) => {
    if (chart.canManage(req.ax)) return next();
    if (!chart.canView(req.ax)) return next('route');
    fail(req, res, Object.assign(new Error('Only admins and accounting staff with access to all properties change the chart of accounts.'), { status: 403 }), '/app/accounting/chart');
  };
  r.post('/accounting/chart', manageChart, wrap((req, res) => {
    const input = { code: String(req.body.code || '').trim(), name: String(req.body.name || '').trim(), type: String(req.body.type || ''), parent_id: String(req.body.parent_id || ''), description: String(req.body.description || '').trim(), is_maintenance: req.body.is_maintenance ? '1' : '0' };
    try {
      const a = R.create(req.ax, 'gl_accounts', input, { source: 'form' });
      chartBack(res, chartMsg('done', `Added ${a.code} ${a.name}.`));
    } catch (err) {
      if (err.status !== 400) throw err;
      chartBack(res, `${chartMsg('error', err.message)}&f=${encodeURIComponent(JSON.stringify(input))}#add`);
    }
  }));
  r.post('/accounting/chart/import', manageChart, upload.single('file'), wrap((req, res) => {
    const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.csv || '');
    try {
      const out = chart.importCsv(text, req.ax);
      chartBack(res, chartMsg('done', `Import done: ${out.added} added, ${out.updated} updated, ${out.unchanged} unchanged.`));
    } catch (err) {
      if (err.status !== 400) throw err;
      chartBack(res, `${chartMsg('error', err.message)}#import`);
    }
  }));
  r.post('/accounting/chart/:aid/active', manageChart, wrap((req, res, next) => {
    const a = db.prepare('SELECT * FROM gl_accounts WHERE id = ?').get(id(req.params.aid));
    if (!a) return next();
    const on = req.body.active === '1';
    try {
      R.update(req.ax, 'gl_accounts', a.id, { active: on ? '1' : '0' }, { source: 'form' });
      chartBack(res, chartMsg('done', `${a.code} ${a.name} is now ${on ? 'on' : 'off'}.`) + (on ? '' : '&inactive=1'));
    } catch (err) {
      if (err.status !== 400) throw err;
      chartBack(res, chartMsg('error', err.message));
    }
  }));
  r.post('/accounting/chart/:aid/delete', manageChart, wrap((req, res, next) => {
    const a = db.prepare('SELECT * FROM gl_accounts WHERE id = ?').get(id(req.params.aid));
    if (!a) return next();
    const why = chart.deleteBlocker(a);
    if (why) return chartBack(res, chartMsg('error', `${a.code} ${a.name} cannot be deleted because ${why}.`));
    R.remove(req.ax, 'gl_accounts', a.id);
    chartBack(res, chartMsg('done', `Deleted ${a.code} ${a.name}.`));
  }));
  r.get('/accounting/1099', staffOnly, (req, res) => {
    const year = Number.parseInt(req.query.year, 10) || new Date().getUTCFullYear() - 1;
    const out = accounting.vendor1099(year, { propertyIds: req.ax.isAdmin ? null : managedIds(req.ax) });
    const override = req.query.threshold ? R.dollarsToCents(req.query.threshold) : null;
    if (Number.isSafeInteger(override) && override > 0) { out.threshold_cents = override; out.vendors.forEach((v) => { v.reportable = v.paid_cents >= override; }); }
    const T = require('../lib/tax1099');
    const tax = T.canManage(req.ax) ? { payers: T.payers(), filings: T.filingsFor(year), profiles: new Map(out.vendors.map((v) => [v.id, T.profileFor(v.id)])) } : null;
    res.render('ops/tax1099', { title: `1099-NEC review · ${year}`, out, year, tax, mask: T.mask, taxMsg: typeof req.query.done === 'string' ? req.query.done.slice(0, 200) : '', taxError: typeof req.query.error === 'string' ? req.query.error.slice(0, 300) : '' });
  });

  // 1099 filing preparation (lib/tax1099): payers, vendor tax profiles, filings.
  // Full taxpayer numbers: admins and accounting staff with edit access to all properties only.
  const taxOnly = (req, res, next) => (require('../lib/tax1099').canManage(req.ax) ? next() : next('route'));
  const taxDo = (fn) => (req, res, next) => {
    try { fn(req, res, require('../lib/tax1099')); } catch (e) {
      if (!e.status || e.status === 404) return next(e.status === 404 ? undefined : e);
      const back = String(req.get('referer') || '').replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '');
      res.redirect(303, `${/^\/app\/accounting\/1099(\/|$)/.test(back) ? back : '/app/accounting/1099'}?error=${encodeURIComponent(e.message)}`);
    }
  };
  const taxBack = (res, path, msg) => res.redirect(303, `${path}${path.includes('?') ? '&' : '?'}done=${encodeURIComponent(msg)}`);
  r.get('/accounting/1099/payers', staffOnly, taxOnly, (req, res) => {
    const T = require('../lib/tax1099');
    res.render('ops/tax-payers', { title: '1099 payers', payers: T.payers(), props: T.propertyPayers(), mask: T.mask, taxMsg: req.query.done || '', taxError: req.query.error || '', edit: T.getPayer(id(req.query.edit)) });
  });
  r.post('/accounting/1099/payers', staffOnly, taxOnly, taxDo((req, res, T) => { const p = T.savePayer(req.body, id(req.body.id)); taxBack(res, '/app/accounting/1099/payers', `Saved ${p.name}.`); }));
  r.post('/accounting/1099/properties', staffOnly, taxOnly, taxDo((req, res, T) => {
    for (const [k, v] of Object.entries(req.body)) { const m = /^p(\d+)$/.exec(k); if (m) T.setPropertyPayer(Number(m[1]), id(v)); }
    taxBack(res, '/app/accounting/1099/payers', 'Saved which payer each property files under.');
  }));
  r.get('/accounting/1099/vendors/:vid', staffOnly, taxOnly, (req, res, next) => {
    const T = require('../lib/tax1099');
    const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id(req.params.vid));
    if (!v) return next();
    const p = T.profileFor(v.id);
    res.render('ops/tax-vendor', { title: `Tax details · ${v.company_name}`, v, p, problems: T.problemsFor(v, p), mask: T.mask, taxMsg: req.query.done || '', taxError: req.query.error || '', year: id(req.query.year) || '', filing: id(req.query.filing) || '' });
  });
  r.post('/accounting/1099/vendors/:vid', staffOnly, taxOnly, taxDo((req, res, T) => {
    const p = T.saveProfile(id(req.params.vid), req.body);
    const fid = id(req.body.filing);
    if (fid && T.getFiling(fid)) return taxBack(res, `/app/accounting/1099/filings/${fid}`, `Saved tax details for ${p.legal_name}.`);
    taxBack(res, `/app/accounting/1099/vendors/${p.vendor_id}`, 'Saved.');
  }));
  r.post('/accounting/1099/prepare', staffOnly, taxOnly, taxDo((req, res, T) => {
    const f = T.prepare(req.body.year, id(req.body.payer_id), req.ax.userId);
    taxBack(res, `/app/accounting/1099/filings/${f.id}`, 'Totals are up to date with paid bills.');
  }));
  r.get('/accounting/1099/filings/:fid', staffOnly, taxOnly, (req, res, next) => {
    const T = require('../lib/tax1099');
    const rv = T.review(id(req.params.fid));
    if (!rv || rv.filing.status === 'void') return next();
    res.render('ops/tax-filing', { title: `1099-NEC ${rv.filing.year} · ${rv.payer.name}`, rv, mask: T.mask, M: require('../lib/mail'), taxMsg: req.query.done || '', taxError: req.query.error || '' });
  });
  r.post('/accounting/1099/filings/:fid/forms/:vid', staffOnly, taxOnly, taxDo((req, res, T) => {
    T.setIncluded(id(req.params.fid), id(req.params.vid), req.body.action === 'include', req.body.note);
    taxBack(res, `/app/accounting/1099/filings/${req.params.fid}`, req.body.action === 'include' ? 'Vendor put back on the filing.' : 'Vendor left off the filing.');
  }));
  r.get('/accounting/1099/filings/:fid/export.csv', staffOnly, taxOnly, taxDo((req, res, T) => {
    const f = T.getFiling(id(req.params.fid));
    if (!f || f.status === 'void') throw Object.assign(new Error('Not found'), { status: 404 });
    const csv = T.exportCsv(f.id, req.ax.userId);
    res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="1099-nec-${f.year}-payer-${f.payer_id}.csv"`, 'cache-control': 'no-store' }).send(csv);
  }));
  r.get('/accounting/1099/filings/:fid/copies/:vid?', staffOnly, taxOnly, (req, res, next) => {
    const T = require('../lib/tax1099');
    const rv = T.review(id(req.params.fid));
    if (!rv || rv.filing.status === 'void') return next();
    const want = req.params.vid ? rv.included.filter((x) => x.vendor_id === id(req.params.vid)) : rv.included;
    const copies = want.map((x) => T.copyFor(x.id)).filter(Boolean);
    if (!copies.length) return res.redirect(303, `/app/accounting/1099/filings/${rv.filing.id}?error=${encodeURIComponent('Add the missing tax details before printing copies.')}`);
    res.set('cache-control', 'no-store').render('ops/tax-copy', { title: `1099-NEC ${rv.filing.year} recipient cop${copies.length === 1 ? 'y' : 'ies'}`, copies, staffView: true });
  });
  r.post('/accounting/1099/filings/:fid/deliver/:vid', staffOnly, taxOnly, taxDo((req, res, T) => {
    T.deliver(id(req.params.fid), id(req.params.vid), req.body, req.ax);
    taxBack(res, `/app/accounting/1099/filings/${req.params.fid}`, req.body.method === 'electronic' ? 'Sent: the vendor was notified and can open the copy in their portal.' : 'Recorded as mailed.');
  }));
  r.post('/accounting/1099/filings/:fid/mail/:vid', staffOnly, taxOnly, async (req, res, next) => {
    const T = require('../lib/tax1099');
    const path = `/app/accounting/1099/filings/${id(req.params.fid)}`;
    try {
      const rv = T.review(id(req.params.fid));
      if (!rv || rv.filing.status === 'void') return next();
      const x = rv.included.find((f) => f.vendor_id === id(req.params.vid));
      if (!x) throw Object.assign(new Error('This vendor is not on the filing.'), { status: 400 });
      const p = await require('../lib/mail').send('tax1099', x.id, {}, req.ax);
      taxBack(res, path, `Sent to the printer${p.expected_on ? `; expected to arrive ${p.expected_on}` : ''}. Recorded as mailed.`);
    } catch (e) {
      if (!e.status || e.status >= 500 && e.status !== 502) return next(e);
      res.redirect(303, `${path}?error=${encodeURIComponent(e.message)}`);
    }
  });
  r.post('/accounting/1099/filings/:fid/filed', staffOnly, taxOnly, taxDo((req, res, T) => { T.markFiled(id(req.params.fid), req.body); taxBack(res, `/app/accounting/1099/filings/${req.params.fid}`, 'Recorded as filed. The filing is now locked.'); }));
  r.post('/accounting/1099/filings/:fid/void', staffOnly, taxOnly, taxDo((req, res, T) => {
    const f = T.getFiling(id(req.params.fid));
    T.voidFiling(id(req.params.fid));
    taxBack(res, `/app/accounting/1099?year=${f.year}`, 'Draft filing thrown away.');
  }));

  // Banking
  r.get('/bank_accounts/:id/reconcile', staffOnly, (req, res, next) => {
    const bank = R.get(req.ax, 'bank_accounts', id(req.params.id));
    if (!bank) return next();
    const recs = db.prepare('SELECT * FROM reconciliations WHERE bank_account_id = ? ORDER BY statement_date DESC').all(bank.id);
    const open = recs.find((x) => x.status === 'open');
    const txs = db.prepare('SELECT * FROM bank_transactions WHERE bank_account_id = ? ORDER BY posted_on DESC, id DESC LIMIT 300').all(bank.id);
    const feed = require('../lib/bankfeed');
    const conn = feed.connectionFor(bank.id);
    res.render('ops/bank', {
      title: `Banking · ${bank.name}`, bank, recs, view: open ? accounting.reconciliationView(open.id) : null, txs, book: accounting.bookBalance(bank), result: req.query.result || '',
      feed: { enabled: feed.enabled(), conn, choices: conn ? feed.choices(conn) : [], canEdit: R.getDef('bank_accounts').canUpdate(req.ax, bank) }, feedError: typeof req.query.feed_error === 'string' ? req.query.feed_error.slice(0, 300) : '',
    });
  });

  // Live bank feed (Plaid adapter, lib/bankfeed). Same access as importing a CSV.
  const feedBank = (req) => {
    const bank = R.get(req.ax, 'bank_accounts', id(req.params.id));
    return bank && bank.gl_account_id && R.getDef('bank_accounts').canUpdate(req.ax, bank) ? bank : null;
  };
  const feedAction = (fn) => async (req, res, next) => {
    const bank = feedBank(req);
    if (!bank) return next();
    const back = `/app/bank_accounts/${bank.id}/reconcile`;
    try {
      const out = await fn(req, bank, require('../lib/bankfeed'));
      if (out && out.redirect) return res.redirect(303, out.redirect);
      res.redirect(303, `${back}?result=${encodeURIComponent(out || 'Done.')}#feed`);
    } catch (e) {
      if (!e.status) return next(e);
      res.redirect(303, `${back}?feed_error=${encodeURIComponent(e.message)}#feed`);
    }
  };
  const syncMsg = (n) => `Bank feed: ${n.added} new line${n.added === 1 ? '' : 's'}${n.changed ? `, ${n.changed} changed` : ''}${n.removed ? `, ${n.removed} removed` : ''}; ${n.matched} matched automatically.`;
  r.post('/bank_accounts/:id/feed/connect', staffOnly, feedAction(async (req, bank, feed) => {
    const out = await feed.startLink(bank, { userId: req.ax.userId, siteName, returnUrl: `${publicBaseUrl}/app/bank_accounts/${bank.id}/feed/return` });
    return { redirect: out.url };
  }));
  r.get('/bank_accounts/:id/feed/return', staffOnly, feedAction(async (req, bank, feed) => {
    const out = await feed.finishLink(bank);
    if (out.renewed) return syncMsg(await feed.sync(bank));
    if (!out.chosen) return 'Connected. Choose which account at the bank this is.';
    return `Connected to ${out.connection.account_name} ····${out.connection.account_mask}. ${syncMsg(await feed.sync(bank))}`;
  }));
  r.post('/bank_accounts/:id/feed/account', staffOnly, feedAction(async (req, bank, feed) => {
    const c = feed.chooseAccount(bank, req.body.account_id);
    return `Connected to ${c.account_name} ····${c.account_mask}. ${syncMsg(await feed.sync(bank))}`;
  }));
  r.post('/bank_accounts/:id/feed/sync', staffOnly, feedAction(async (req, bank, feed) => syncMsg(await feed.sync(bank))));
  r.post('/bank_accounts/:id/feed/disconnect', staffOnly, feedAction(async (req, bank, feed) => (await feed.disconnect(bank) ? 'Bank feed disconnected. Lines already imported stay.' : 'Nothing was connected.')));
  r.post('/bank_accounts/:id/import', staffOnly, upload.single('file'), wrap((req, res, next) => {
    const bank = R.get(req.ax, 'bank_accounts', id(req.params.id));
    if (!bank || !bank.gl_account_id || !R.getDef('bank_accounts').canUpdate(req.ax, bank)) return next();
    if (!req.file) throw Object.assign(new Error('Choose a CSV file from your bank.'), { status: 400 });
    const out = accounting.importBankCsv(bank.id, req.file.buffer.toString('utf8'));
    res.redirect(303, `/app/bank_accounts/${bank.id}/reconcile?result=${encodeURIComponent(`Imported ${out.added}, skipped ${out.skipped} already imported, ${out.bad} unreadable; ${out.matched} matched automatically.`)}`);
  }));
  r.post('/bank_accounts/:id/tx/:tx', staffOnly, wrap((req, res, next) => {
    const bank = R.get(req.ax, 'bank_accounts', id(req.params.id));
    const tx = bank && db.prepare('SELECT * FROM bank_transactions WHERE id = ? AND bank_account_id = ?').get(id(req.params.tx), bank.id);
    if (!tx || !R.getDef('bank_accounts').canUpdate(req.ax, bank)) return next();
    if (req.body.action === 'ignore') accounting.ignoreTx(tx.id);
    else if (req.body.action === 'unmatch') accounting.unmatch(tx.id);
    else if (req.body.action === 'match') {
      const [type, mid] = String(req.body.target || '').split(':');
      if (!['payment', 'bill'].includes(type) || !id(mid) || !R.get(req.ax, type === 'payment' ? 'payments' : 'bills', id(mid))) throw Object.assign(new Error('Choose a payment or bill to match.'), { status: 400 });
      accounting.setMatch(tx.id, type, id(mid));
    }
    res.redirect(303, `/app/bank_accounts/${bank.id}/reconcile`);
  }));
  r.post('/bank_accounts/:id/reconciliations', staffOnly, wrap((req, res, next) => {
    const bank = R.get(req.ax, 'bank_accounts', id(req.params.id));
    if (!bank || !R.getDef('bank_accounts').canUpdate(req.ax, bank)) return next();
    if (req.body.close) accounting.closeReconciliation(id(req.body.close), req.ax);
    else {
      const bal = R.dollarsToCents(req.body.statement_balance);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(req.body.statement_date || '') || !Number.isSafeInteger(bal)) throw Object.assign(new Error('Enter the statement date and ending balance.'), { status: 400 });
      if (db.prepare("SELECT 1 FROM reconciliations WHERE bank_account_id = ? AND status = 'open'").get(bank.id)) throw Object.assign(new Error('Finish the open reconciliation first.'), { status: 400 });
      db.prepare('INSERT INTO reconciliations (bank_account_id, statement_date, statement_balance_cents) VALUES (?, ?, ?)').run(bank.id, req.body.statement_date, bal);
    }
    res.redirect(303, `/app/bank_accounts/${bank.id}/reconcile`);
  }));

  // --------------------------------------------------------------- Leasing
  r.get('/leasing', staffOnly, (req, res) => {
    const ids = managedIds(req.ax);
    const ph = ids.map(() => '?').join(',') || 'NULL';
    res.render('ops/leasing', {
      title: 'Applicants overview', funnel: leasing.funnel(ids, { days: Number(req.query.days) || 90 }), props: propsList(ids),
      apps: db.prepare(`SELECT a.*, p.name AS property_name, u.unit_number FROM applications a JOIN properties p ON p.id = a.property_id LEFT JOIN units u ON u.id = a.unit_id
        WHERE a.property_id IN (${ph}) AND a.status IN ('submitted', 'screening', 'review', 'approved') ORDER BY a.id DESC LIMIT 100`).all(...ids),
      tours: db.prepare(`SELECT pr.*, p.name AS property_name FROM prospects pr JOIN properties p ON p.id = pr.property_id WHERE pr.property_id IN (${ph}) AND pr.tour_at >= datetime('now', '-1 day') ORDER BY pr.tour_at LIMIT 50`).all(...ids),
      forecast: marketing.vacancyForecast(ids), publicBaseUrl, moveIns: require('../lib/move-in').upcoming(ids),
    });
  });
  r.get('/leasing/policy/:pid', staffOnly, (req, res, next) => {
    const pid = id(req.params.pid);
    if (!R.manages(req.ax, pid)) return next();
    res.render('ops/policy', { title: 'Screening criteria', policy: leasing.policy(pid), property: db.prepare('SELECT * FROM properties WHERE id = ?').get(pid), saved: req.query.saved === '1', publicBaseUrl });
  });
  r.post('/leasing/policy/:pid', staffOnly, wrap((req, res, next) => {
    const pid = id(req.params.pid);
    if (!R.manages(req.ax, pid)) return next();
    leasing.savePolicy(pid, req.body);
    res.redirect(303, `/app/leasing/policy/${pid}?saved=1`);
  }));
  // Screening agencies (lib/screening): named in denial notices; applicants complete screening on the agency's site.
  r.get('/leasing/agencies', staffOnly, (req, res) => {
    const S = require('../lib/screening');
    res.render('ops/screening-agencies', {
      title: 'Screening agencies', list: S.agencies({ all: true }), canManage: S.canManage(req.ax), edit: S.getAgency(id(req.query.edit)),
      done: msg(req.query.done), error: msg(req.query.error),
    });
  });
  const agencyDo = (fn) => (req, res, next) => {
    const S = require('../lib/screening');
    if (!S.canManage(req.ax)) return next();
    try { res.redirect(303, `/app/leasing/agencies?done=${encodeURIComponent(fn(S, req))}`); } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      res.redirect(303, `/app/leasing/agencies?error=${encodeURIComponent(e.message)}${req.body.id ? `&edit=${id(req.body.id)}` : ''}`);
    }
  };
  r.post('/leasing/agencies', staffOnly, agencyDo((S, req) => `Saved ${S.saveAgency(req.body, req.body.id ? id(req.body.id) : null).name}.`));
  r.post('/leasing/agencies/:aid/active', staffOnly, agencyDo((S, req) => {
    const a = S.setActive(id(req.params.aid), req.body.active === '1');
    return a.active ? `${a.name} is back on the list.` : `${a.name} retired. Applications that used it keep it.`;
  }));
  r.get('/leasing/applications/:id', staffOnly, (req, res, next) => {
    const a = R.get(req.ax, 'applications', id(req.params.id));
    if (!a) return next();
    const unit = a.unit_id ? db.prepare('SELECT * FROM units WHERE id = ?').get(a.unit_id) : null;
    res.render('ops/application', {
      title: `Application #${a.id}`, a, unit, policy: leasing.policy(a.property_id), evaluation: a.evaluation_json ? JSON.parse(a.evaluation_json) : leasing.evaluate(a.id),
      screening: a.screening_json ? JSON.parse(a.screening_json) : {}, details: JSON.parse(a.details_json || '{}'), units: leasing.openUnits(a.property_id),
      property: db.prepare('SELECT * FROM properties WHERE id = ?').get(a.property_id), canManage: R.manages(req.ax, a.property_id),
      agencies: require('../lib/screening').agencies(), agency: require('../lib/screening').agencyFor(a),
      noticePreview: require('../lib/screening').adverseNotice(a, { decision: 'denied', reason: '[the reason you give]', siteName, propertyName: db.prepare('SELECT name FROM properties WHERE id = ?').get(a.property_id).name }),
      sent: msg(req.query.sent),
    });
  });
  r.post('/leasing/applications/:id/request-screening', staffOnly, wrap((req, res, next) => {
    const a = R.get(req.ax, 'applications', id(req.params.id));
    if (!a || !R.manages(req.ax, a.property_id)) return next();
    const agency = require('../lib/screening').request(a.id, id(req.body.agency_id), req.ax, { siteName });
    res.redirect(303, `/app/leasing/applications/${a.id}?sent=${encodeURIComponent(`Asked the applicant to complete screening with ${agency.name}.`)}`);
  }));
  r.post('/leasing/applications/:id/:action(screening|decide|convert|unit|withdraw)', staffOnly, wrap((req, res, next) => {
    const a = R.get(req.ax, 'applications', id(req.params.id));
    if (!a || !R.manages(req.ax, a.property_id)) return next();
    const act = req.params.action;
    if (act === 'screening') leasing.recordScreening(a.id, req.body, req.ax);
    else if (act === 'decide') leasing.decide(a.id, { decision: req.body.decision, reason: req.body.reason, conditions: req.body.conditions }, req.ax, { siteName });
    else if (act === 'unit') { R.update(req.ax, 'applications', a.id, { unit_id: req.body.unit_id || null }, { source: 'form' }); leasing.evaluate(a.id); }
    else if (act === 'withdraw') db.prepare("UPDATE applications SET status = 'withdrawn', updated_at = datetime('now') WHERE id = ? AND status NOT IN ('converted')").run(a.id);
    else if (act === 'convert') {
      const out = leasing.convertToLease(a.id, {
        start_date: req.body.start_date, end_date: req.body.end_date || null, rent_cents: R.dollarsToCents(req.body.rent),
        deposit_cents: req.body.deposit ? R.dollarsToCents(req.body.deposit) : 0, rent_due_day: Number(req.body.rent_due_day) || 1,
      }, req.ax, { siteName });
      for (const l of out.links) require('../lib/mailer').queue({ to: l.email, kind: 'signature_request', subject: 'Please sign your lease', body: `Hi ${l.name},\n\nYour lease is ready to review and sign:\n${publicBaseUrl}/sign/${l.token}\n\nThe link is personal; do not forward it.` });
      const links = Buffer.from(JSON.stringify(out.links.map((l) => ({ name: l.name, role: l.role, url: `${publicBaseUrl}/sign/${l.token}` })))).toString('base64url');
      return res.redirect(303, `/app/leases/${out.lease.id}/ledger?links=${links}`);
    }
    res.redirect(303, `/app/leasing/applications/${a.id}`);
  }));

  // ----------------------------------------------------------- Maintenance
  r.get('/maintenance', staffOnly, (req, res) => {
    const ids = managedIds(req.ax);
    res.render('ops/maintenance', {
      title: 'Repairs overview', triage: maintenance.triageQueue(ids), board: maintenance.makeReadyBoard(ids), risk: maintenance.assetRisk(ids).slice(0, 15),
      repeats: maintenance.repeatRepairs(ids), vendors: R.list(req.ax, 'vendors', { per_page: 100 }).data, done: req.query.done || '',
      pmDue: ids.length ? db.prepare(`SELECT s.*, p.name AS property_name FROM pm_schedules s JOIN properties p ON p.id = s.property_id WHERE s.active = 1 AND s.property_id IN (${ids.map(() => '?').join(',')}) ORDER BY s.next_due_on LIMIT 20`).all(...ids) : [],
      anomalies: insights.list(ids, { isAdmin: req.ax.isAdmin, kind: 'billing_anomaly' }),
    });
  });
  // Response and completion targets (lib/sla): open jobs against their targets, how the last 90 days went, the targets.
  r.get('/maintenance/sla', staffOnly, (req, res) => {
    const SLA = require('../lib/sla');
    const ids = managedIds(req.ax);
    const pick = id(req.query.property_id);
    const sel = pick && ids.includes(pick) ? [pick] : ids;
    const jobs = SLA.openJobs(sel);
    const editable = ids.filter((pid) => R.manages(req.ax, pid, 'maintenance'));
    const tp = id(req.query.targets_for);
    const targetsFor = tp && editable.includes(tp) ? tp : null;
    res.render('ops/sla', { title: 'Repair time targets', SLA, props: propsList(ids), pick, jobs,
      counts: { respond: jobs.filter((j) => j.sla.respond.status === 'overdue').length, finish: jobs.filter((j) => j.sla.finish.status === 'overdue').length, soon: jobs.filter((j) => j.sla.worst === 'soon').length },
      perf: SLA.performance(sel), base: SLA.targetsFor(null), canBase: req.ax.isAdmin, editProps: propsList(editable), targetsFor,
      own: targetsFor ? SLA.targetsFor(targetsFor) : null, overrides: SLA.overrides(ids),
      saved: typeof req.query.saved === 'string' ? 'Targets saved. New repair requests use them; open ones keep their due times unless their priority changes.' : '',
      error: typeof req.query.error === 'string' ? req.query.error.slice(0, 400) : '' });
  });
  r.post('/maintenance/sla/targets', staffOnly, (req, res) => {
    const SLA = require('../lib/sla');
    const pid = req.body.property_id ? id(req.body.property_id) : null;
    if (pid ? !managedIds(req.ax).includes(pid) || !R.manages(req.ax, pid, 'maintenance') : !req.ax.isAdmin) return res.status(403).send('You cannot change these targets.');
    const back = (q) => res.redirect(303, `/app/maintenance/sla?${pid ? `targets_for=${pid}&` : ''}${q}#targets`);
    try {
      if (pid && req.body.clear === '1') SLA.clearTargets(pid);
      else SLA.saveTargets(pid, Object.fromEntries(SLA.PRIORITIES.map((p) => [p, { respond_hours: String(req.body[`${p}_respond`] ?? '').trim(), finish_hours: String(req.body[`${p}_finish`] ?? '').trim() }])), req.ax.userId);
      back('saved=1');
    } catch (e) {
      if (e.status !== 400) throw e;
      back(`error=${encodeURIComponent(e.message)}`);
    }
  });
  r.post('/maintenance/triage/:wo', staffOnly, wrap(async (req, res, next) => {
    const wo = R.get(req.ax, 'work_orders', id(req.params.wo));
    if (!wo || !R.manages(req.ax, wo.property_id)) return next();
    const t = db.prepare('SELECT * FROM work_order_triage WHERE work_order_id = ?').get(wo.id);
    if (req.body.action === 'ai') await maintenance.triageAi(wo.id, req.ax.userId);
    else if (req.body.action === 'accept' && t) {
      R.update(req.ax, 'work_orders', wo.id, { category: t.category, priority: t.priority, ...(t.vendor_id && !wo.vendor_id ? { vendor_id: t.vendor_id } : {}) });
      db.prepare("UPDATE work_order_triage SET decision = 'accepted' WHERE work_order_id = ?").run(wo.id);
    } else if (req.body.action === 'dismiss') db.prepare("UPDATE work_order_triage SET decision = 'dismissed' WHERE work_order_id = ?").run(wo.id);
    res.redirect(303, '/app/maintenance#triage');
  }));
  r.post('/maintenance/turn/:unit', staffOnly, wrap((req, res, next) => {
    const unit = R.get(req.ax, 'units', id(req.params.unit));
    if (!unit || !R.manages(req.ax, unit.property_id)) return next();
    maintenance.startTurn(unit.id, req.ax.userId, /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_on || '') ? req.body.due_on : null);
    res.redirect(303, '/app/maintenance#board');
  }));
  r.post('/maintenance/turn-task/:id', staffOnly, wrap((req, res, next) => {
    const t = R.get(req.ax, 'turn_tasks', id(req.params.id));
    if (!t) return next();
    R.update(req.ax, 'turn_tasks', t.id, { status: req.body.status });
    const left = db.prepare("SELECT COUNT(*) AS n FROM turn_tasks WHERE unit_id = ? AND status != 'done'").get(t.unit_id).n;
    if (left === 0) db.prepare("UPDATE units SET status = 'vacant', updated_at = datetime('now') WHERE id = ? AND status = 'make_ready'").run(t.unit_id);
    res.redirect(303, '/app/maintenance#board');
  }));
  r.post('/maintenance/pm-run', staffOnly, wrap((req, res) => {
    if (!req.ax.isAdmin) throw Object.assign(new Error('Preventive maintenance runs automatically every day; only admins run it by hand.'), { status: 403 });
    res.redirect(303, `/app/maintenance?done=${encodeURIComponent(`${maintenance.runPm()} work order(s) created from PM schedules.`)}`);
  }));
  // Photos and videos on a work order (residents, assigned vendors, the property team).
  const woMedia = require('../lib/wo-media');
  const mediaBack = (res, wo, q) => res.redirect(303, `/app/work_orders/${wo.id}?${q}#media`);
  r.post('/work_orders/:id/media', woMedia.receive('files'), wrap((req, res, next) => {
    const wo = R.get(req.ax, 'work_orders', id(req.params.id));
    if (!wo) { woMedia.discard(req.files); return next(); }
    if (req.mediaError) return mediaBack(res, wo, `media_error=${encodeURIComponent(req.mediaError)}`);
    try {
      const ids = woMedia.add(req.ax, wo, req.files, { stage: req.body.stage, caption: req.body.caption, visibility: req.body.visibility });
      mediaBack(res, wo, `media_added=${ids.length}`);
    } catch (err) {
      if (![400, 403].includes(err.status)) throw err;
      mediaBack(res, wo, `media_error=${encodeURIComponent(err.message.slice(0, 400))}`);
    }
  }));
  r.get('/work_orders/:id/media/:mid', (req, res, next) => {
    const wo = R.get(req.ax, 'work_orders', id(req.params.id));
    const m = wo && woMedia.get(req.ax, wo, id(req.params.mid));
    if (!m) return next();
    const name = m.original_name.replace(/[^\w.-]/g, '_');
    res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${name}"`)
      .set('Cache-Control', 'private, max-age=3600').set('X-Content-Type-Options', 'nosniff')
      .type(m.mime_type).sendFile(woMedia.filePath(m), { acceptRanges: true }, (err) => { if (err && !res.headersSent) next(); });
  });
  r.post('/work_orders/:id/media/:mid/delete', wrap((req, res, next) => {
    const wo = R.get(req.ax, 'work_orders', id(req.params.id));
    if (!wo) return next();
    try {
      if (!woMedia.remove(req.ax, wo, id(req.params.mid))) return next();
    } catch (err) {
      if (err.status !== 403) throw err;
      return mediaBack(res, wo, `media_error=${encodeURIComponent(err.message)}`);
    }
    mediaBack(res, wo, 'media_removed=1');
  }));
  r.get('/work_orders/:id/bids/compare', (req, res, next) => {
    const wo = R.get(req.ax, 'work_orders', id(req.params.id));
    if (!wo || !R.manages(req.ax, wo.property_id)) return next();
    res.render('ops/bids', { title: `Bids · ${wo.title}`, wo, bids: maintenance.compareBids(wo.id) });
  });
  r.post('/bids/:id/accept', wrap((req, res, next) => {
    const b = R.get(req.ax, 'bids', id(req.params.id));
    if (!b || !R.manages(req.ax, b.property_id)) return next();
    maintenance.acceptBid(b.id, req.ax.userId);
    res.redirect(303, `/app/work_orders/${b.work_order_id}`);
  }));
  r.get('/inspections/:id/checklist', (req, res, next) => {
    const insp = R.get(req.ax, 'inspections', id(req.params.id));
    if (!insp) return next();
    const before = require('../lib/deposits').moveInFor(insp);
    res.render('ops/inspection', { title: `Inspection #${insp.id}`, insp, items: maintenance.inspectionItems(insp.id).map((it) => ({ ...it, move_in: before ? before.at(it) : null })), before: before ? before.inspection : null, canManage: R.manages(req.ax, insp.property_id), saved: req.query.saved || '' });
  });
  r.post('/inspections/:id/checklist', wrap((req, res, next) => {
    const insp = R.get(req.ax, 'inspections', id(req.params.id));
    if (!insp || !R.manages(req.ax, insp.property_id)) return next();
    const items = maintenance.inspectionItems(insp.id).map((it) => ({ id: it.id, condition: req.body[`c_${it.id}`] || it.condition, notes: req.body[`n_${it.id}`] ?? it.notes }));
    const opened = maintenance.saveInspection(insp.id, items, { createWorkOrders: Boolean(req.body.create_work_orders), userId: req.ax.userId });
    if (req.body.complete) R.update(req.ax, 'inspections', insp.id, { status: 'completed' });
    res.redirect(303, `/app/inspections/${insp.id}/checklist?saved=${opened}`);
  }));

  // ------------------------------------------------------------- Marketing
  r.get('/marketing', staffOnly, (req, res) => {
    const ids = managedIds(req.ax);
    const listings = req.ax.isAdmin ? db.prepare("SELECT id, title FROM listings ORDER BY id DESC LIMIT 200").all() : db.prepare('SELECT id, title FROM listings WHERE owner_id = ? ORDER BY id DESC LIMIT 200').all(req.ax.userId);
    res.render('ops/marketing', {
      title: 'Advertising overview', listings, feeds: req.ax.isAdmin ? db.prepare('SELECT * FROM ils_feeds ORDER BY id DESC').all() : [], newFeed: req.query.feed || '',
      chats: db.prepare(`SELECT c.*, l.title AS listing_title FROM chat_sessions c LEFT JOIN listings l ON l.id = c.listing_id ORDER BY c.last_at DESC LIMIT 20`).all()
        .filter((c) => req.ax.isAdmin || !c.prospect_id || R.get(req.ax, 'prospects', c.prospect_id)),
      units: ids.length ? db.prepare(`SELECT u.id, u.unit_number, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id WHERE u.property_id IN (${ids.map(() => '?').join(',')}) ORDER BY p.name, u.unit_number LIMIT 300`).all(...ids) : [],
      result: null, check: null, pricing: null, publicBaseUrl,
    });
  });
  r.post('/marketing/:tool(describe|check|price)', staffOnly, wrap(async (req, res) => {
    const ids = managedIds(req.ax);
    const tool = req.params.tool;
    let result = null, check = null, pricing = null;
    if (tool === 'describe') {
      const l = db.prepare('SELECT * FROM listings WHERE id = ?').get(id(req.body.listing_id));
      if (!l || (!req.ax.isAdmin && l.owner_id !== req.ax.userId)) throw Object.assign(new Error('Choose one of your listings.'), { status: 400 });
      result = { listing: l, ...(await marketing.describe(l, { tone: req.body.tone, highlights: req.body.highlights, useAi: req.body.method !== 'template' }, req.ax.userId)) };
      if (req.body.apply === '1') {
        db.prepare("UPDATE listings SET title = ?, description = ? WHERE id = ?").run(String(req.body.title).slice(0, 200), String(req.body.description).slice(0, 10000), l.id);
        return res.redirect(303, `/listings/${l.id}`);
      }
    } else if (tool === 'check') check = { text: String(req.body.text || '').slice(0, 20000), ...marketing.fairHousingCheck(req.body.text) };
    else if (tool === 'price') {
      const u = R.get(req.ax, 'units', id(req.body.unit_id));
      if (!u || !ids.includes(u.property_id)) throw Object.assign(new Error('Choose a unit you manage.'), { status: 400 });
      pricing = marketing.rentSuggestion(u.id);
    }
    const listings = req.ax.isAdmin ? db.prepare('SELECT id, title FROM listings ORDER BY id DESC LIMIT 200').all() : db.prepare('SELECT id, title FROM listings WHERE owner_id = ? ORDER BY id DESC LIMIT 200').all(req.ax.userId);
    res.render('ops/marketing', {
      title: 'Advertising overview', listings, feeds: req.ax.isAdmin ? db.prepare('SELECT * FROM ils_feeds ORDER BY id DESC').all() : [], newFeed: '', chats: [],
      units: ids.length ? db.prepare(`SELECT u.id, u.unit_number, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id WHERE u.property_id IN (${ids.map(() => '?').join(',')}) ORDER BY p.name, u.unit_number LIMIT 300`).all(...ids) : [],
      result, check, pricing, publicBaseUrl,
    });
  }));
  r.post('/marketing/feeds', wrap((req, res) => {
    if (!req.ax.isAdmin) throw Object.assign(new Error('Only admins create syndication feeds.'), { status: 403 });
    if (req.body.revoke) { db.prepare("UPDATE ils_feeds SET revoked_at = datetime('now') WHERE id = ?").run(id(req.body.revoke)); return res.redirect(303, '/app/marketing#feeds'); }
    const token = marketing.createFeed(req.body.name, req.ax.userId);
    res.redirect(303, `/app/marketing?feed=${encodeURIComponent(token)}#feeds`);
  }));
  r.post('/listing-images/:id/tag', staffOnly, wrap(async (req, res, next) => {
    const img = db.prepare('SELECT i.*, l.owner_id FROM listing_images i JOIN listings l ON l.id = i.listing_id WHERE i.id = ?').get(id(req.params.id));
    if (!img || (!req.ax.isAdmin && img.owner_id !== req.ax.userId)) return next();
    await marketing.tagPhoto(img.id, req.ax.userId);
    res.redirect(303, `/listings/${img.listing_id}`);
  }));
  r.post('/listings/:id/tag-photos', staffOnly, wrap(async (req, res, next) => {
    const l = db.prepare('SELECT * FROM listings WHERE id = ?').get(id(req.params.id));
    if (!l || (!req.ax.isAdmin && l.owner_id !== req.ax.userId)) return next();
    for (const img of db.prepare('SELECT id FROM listing_images WHERE listing_id = ? ORDER BY position LIMIT 20').all(l.id)) await marketing.tagPhoto(img.id, req.ax.userId);
    res.redirect(303, '/app/marketing?done=tagged');
  }));

  // --------------------------------------------------------------- Reports
  const renderReports = (req, res, extra = {}) => res.render('ops/reports', {
    title: 'Report builder', catalog: reports.catalog(req.ax), saved: reports.savedFor(req.ax.userId), result: null, definition: null, explanation: '', question: '', ...extra,
  });
  r.get('/reports', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    if (req.query.saved_id) {
      const s = reports.getSaved(id(req.query.saved_id), req.ax.userId);
      if (!s) return next();
      const def = JSON.parse(s.definition_json);
      const result = reports.run(def, req.ax);
      if (req.query.format === 'csv') return res.type('text/csv').set('Content-Disposition', `attachment; filename="report-${s.id}.csv"`).send(reports.toCsv(result));
      return renderReports(req, res, { result, definition: result.definition, explanation: s.name });
    }
    renderReports(req, res);
  });
  r.post('/reports', wrap(async (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    let definition, explanation = '', question = '';
    if (req.body.mode === 'ask') {
      question = String(req.body.question || '');
      const q = await reports.fromQuestion(question, req.ax);
      definition = q.definition; explanation = `${q.explanation} (${q.method === 'ai' ? 'written by AI' : 'keyword match'})`;
    } else {
      const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
      const filters = arr(req.body.f_column).map((c, i) => ({ column: c, op: arr(req.body.f_op)[i], value: arr(req.body.f_value)[i] })).filter((f) => f.column && f.value !== undefined && f.value !== '');
      definition = {
        dataset: req.body.dataset, columns: arr(req.body.columns), filters, group_by: req.body.group_by || null,
        aggregates: req.body.agg_fn ? [{ fn: req.body.agg_fn, column: req.body.agg_fn === 'count' ? null : req.body.agg_column }] : [],
        sort: req.body.sort_column ? { column: req.body.sort_column, dir: req.body.sort_dir } : null,
      };
      if (req.body.definition_json) definition = JSON.parse(req.body.definition_json);
    }
    const result = reports.run(definition, req.ax);
    if (req.body.format === 'csv') return res.type('text/csv').set('Content-Disposition', 'attachment; filename="report.csv"').send(reports.toCsv(result));
    if (req.body.save_name) {
      reports.save(req.ax.userId, req.body.save_name, result.definition, req.body.schedule || 'none');
      return res.redirect(303, '/app/reports');
    }
    renderReports(req, res, { result, definition: result.definition, explanation, question });
  }));
  r.post('/reports/:id/delete', (req, res) => {
    db.prepare('DELETE FROM saved_reports WHERE id = ? AND user_id = ?').run(id(req.params.id), req.ax.userId);
    res.redirect(303, '/app/reports');
  });

  // -------------------------------------------------------------- Insights
  r.get('/insights', (req, res, next) => {
    if (!reports.canReport(req.ax)) return next('route');
    const ids = reports.propertyIdsFor(req.ax);
    const allowed = new Set(ids);
    const filt = (rows) => (req.ax.isAdmin ? rows : rows.filter((x) => allowed.has(x.property_id)));
    res.render('ops/insights', {
      title: 'Suggestions', items: insights.list(ids, { isAdmin: req.ax.isAdmin, kind: req.query.kind || null }), kind: req.query.kind || '',
      delinquency: isStaff(req.ax) ? filt(insights.delinquencyScores()).slice(0, 20) : [], churn: isStaff(req.ax) ? filt(insights.churnScores()).slice(0, 20) : [],
      lastScan: db.prepare("SELECT * FROM job_runs WHERE job = 'insights_scan' ORDER BY id DESC LIMIT 1").get(), done: req.query.done || '',
    });
  });
  r.post('/insights/scan', staffOnly, wrap((req, res) => {
    const out = insights.scan();
    res.redirect(303, `/app/insights?done=${encodeURIComponent(`Scan finished: ${out.found} open item(s), ${out.resolved} resolved.`)}`);
  }));
  r.post('/insights/:id', staffOnly, (req, res, next) => {
    const it = db.prepare('SELECT * FROM insights WHERE id = ?').get(id(req.params.id));
    if (!it || !(req.ax.isAdmin || (it.property_id && R.manages(req.ax, it.property_id)))) return next();
    db.prepare('UPDATE insights SET status = ? WHERE id = ?').run(req.body.status === 'open' ? 'open' : 'dismissed', it.id);
    res.redirect(303, '/app/insights');
  });

  // ------------------------------------------------- Messages, notifications
  r.get('/messages', (req, res) => {
    const leases = isStaff(req.ax) ? leaseOptions(req.ax) : [];
    res.render('ops/messages', { title: 'Messages', threads: notify.threadsFor(req.ax.userId), contacts: notify.contactsFor(req.ax), leases, draft: null, templates: Object.keys(aiTools.MESSAGE_TEMPLATES) });
  });
  r.post('/messages', wrap((req, res) => {
    const allowed = new Set(notify.contactsFor(req.ax).map((c) => c.id));
    const to = (Array.isArray(req.body.to) ? req.body.to : [req.body.to]).map(id).filter((x) => x && allowed.has(x));
    const tid = notify.startThread({ subject: req.body.subject, fromUserId: req.ax.userId, toUserIds: to, body: req.body.body });
    res.redirect(303, `/app/messages/${tid}`);
  }));
  r.post('/messages/draft', staffOnly, wrap(async (req, res) => {
    const lease = R.get(req.ax, 'leases', id(req.body.lease_id));
    if (!lease) throw Object.assign(new Error('Choose a lease.'), { status: 400 });
    const me = db.prepare('SELECT display_name FROM users WHERE id = ?').get(req.ax.userId).display_name;
    const draft = await aiTools.draftMessage({ leaseId: lease.id, purpose: req.body.purpose, notes: req.body.notes, ax: req.ax, senderName: me });
    res.render('ops/messages', {
      title: 'Messages', threads: notify.threadsFor(req.ax.userId), contacts: notify.contactsFor(req.ax),
      leases: leaseOptions(req.ax), draft: { ...draft, purpose: req.body.purpose, lease_id: lease.id }, templates: Object.keys(aiTools.MESSAGE_TEMPLATES),
    });
  }));
  r.get('/messages/:id', (req, res, next) => {
    const t = notify.thread(id(req.params.id), req.ax.userId);
    if (!t) return next();
    res.render('ops/thread', { title: t.subject, t });
  });
  r.post('/messages/:id', wrap((req, res, next) => {
    if (!notify.reply(id(req.params.id), req.ax.userId, req.body.body)) return next();
    res.redirect(303, `/app/messages/${req.params.id}`);
  }));
  r.get('/notifications', (req, res) => {
    const rows = notify.list(req.ax.userId);
    const sms = require('../lib/sms');
    res.render('ops/notifications', {
      title: 'Notifications', rows, sms: { contact: sms.contactFor(req.ax.userId), enabled: sms.enabled(), consent: sms.CONSENT_TEXT, note: sms.ATTORNEY_NOTE, mask: sms.maskPhone },
      textMsg: req.query.texts || '', textError: req.query.error || '',
    });
  });
  r.post('/notifications/texts', (req, res) => {
    const sms = require('../lib/sms');
    try {
      if (req.body.action === 'stop') { sms.optOut(req.ax.userId, 'settings'); return res.redirect(303, '/app/notifications?texts=off#texts'); }
      sms.optIn(req.ax.userId, { phone: req.body.phone, consent: req.body.consent === 'yes', ip: req.ip });
      res.redirect(303, '/app/notifications?texts=on#texts');
    } catch (e) {
      if (!e.status) throw e;
      res.redirect(303, `/app/notifications?error=${encodeURIComponent(e.message)}#texts`);
    }
  });
  r.post('/notifications/read', (req, res) => {
    notify.markRead(req.ax.userId, id(req.body.id));
    const n = req.body.id ? db.prepare('SELECT link FROM notifications WHERE id = ? AND user_id = ?').get(id(req.body.id), req.ax.userId) : null;
    res.redirect(303, n?.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/app/notifications');
  });

  // ---------------------------------------------------------------- Portal
  r.get('/portal', (req, res) => {
    const ax = req.ax;
    const leases = ax.roles.has('resident') ? db.prepare(`SELECT l.*, u.unit_number, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
      WHERE l.id IN (SELECT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?) ORDER BY l.start_date DESC`).all(ax.userId)
      .map((l) => ({ ...l, balance: accounting.leaseBalance(l.id), open: accounting.openCharges(l.id), ledger: accounting.leaseLedger(l.id).slice(-12).reverse(), signature: leasing.signatureStatus('lease', l.id), insurance: db.prepare('SELECT * FROM insurance_policies WHERE lease_id = ? ORDER BY expires_on DESC LIMIT 1').get(l.id) })) : [];
    const resident = leases.length ? {
      workOrders: R.list(ax, 'work_orders', { per_page: 10 }).data,
      announcements: R.list(ax, 'announcements', { per_page: 5 }).data,
      violations: require('../lib/violations').forResident(ax.userId),
      plans: require('../lib/collections').forResident(ax.userId),
      planRequests: require('../lib/collections').requestableFor(ax.userId),
      letters: require('../lib/collections').lettersForResident(ax.userId),
      autopay: require('../lib/autopay').forResident(ax.userId),
      moveIns: require('../lib/move-in').forResident(ax.userId),
      reports: require('../lib/deposits').reportsForResident(ax.userId),
      deposits: require('../lib/deposits').forResident(ax.userId),
      moveOuts: require('../lib/move-out').forResident(ax.userId),
      renewals: require('../lib/renewals').openForResident(ax.userId).map((o) => ({ ...o, lease: leases.find((l) => l.id === o.lease_id) })).filter((o) => o.lease),
    } : null;
    const owner = ax.roles.has('owner') ? { owners: db.prepare('SELECT * FROM owners WHERE user_id = ?').all(ax.userId), props: propsList(ownedIds(ax)) } : null;
    const vendor = ax.roles.has('vendor') ? {
      jobs: R.list(ax, 'work_orders', { per_page: 50 }).data.filter((w) => !['completed', 'cancelled'].includes(w.status)),
      bills: R.list(ax, 'bills', { per_page: 20 }).data, bids: R.list(ax, 'bids', { per_page: 20 }).data,
      vendorIds: db.prepare('SELECT id, company_name FROM vendors WHERE user_id = ?').all(ax.userId),
    } : null;
    if (vendor) {
      const T = require('../lib/tax1099');
      vendor.tax = { forms: T.formsForVendorUser(ax.userId), consents: new Map(vendor.vendorIds.map((v) => [v.id, T.consentFor(v.id)])), points: T.CONSENT_POINTS, note: T.REVIEW_NOTE, msg: ({ consent: 'Thanks: your tax forms will come here instead of by mail.', withdrawn: 'Done: your tax forms will come by mail. We will confirm this in writing.' })[req.query.tax] || '' };
    }
    const woIds = [...(resident ? resident.workOrders : []), ...(vendor ? vendor.jobs : [])].map((w) => w.id);
    const mediaCounts = require('../lib/wo-media').counts(ax, woIds);
    res.render('ops/portal', { title: 'My portal', leases, resident, owner, vendor, mediaCounts, stripe: platform.stripeEnabled(), paid: req.query.paid === '1', cancelled: req.query.cancelled === '1', planRequested: req.query.plan_requested === '1', planError: typeof req.query.plan_error === 'string' ? req.query.plan_error.slice(0, 300) : '', autopayMsg: ({ saved: 'Thanks: your bank account is saved. Autopay turns on as soon as the payment provider confirms it.', cancelled: 'Autopay was not set up.', changed: 'Autopay updated.' })[req.query.autopay] || '', autopayError: typeof req.query.autopay_error === 'string' ? req.query.autopay_error.slice(0, 300) : '', renewalMsg: ({ accepted: 'Thanks: you accepted the renewal. Your new lease is on its way for e-signature; watch your email for the link.', accepted_draft: 'Thanks: you accepted the renewal. Your property manager will send the new lease for e-signature.', declined: 'Thanks for letting us know. Your property manager will be in touch about moving out.' })[req.query.renewal] || '', renewalError: typeof req.query.renewal_error === 'string' ? req.query.renewal_error.slice(0, 300) : '', moveOutMsg: ({ given: 'Thanks: the office has your notice. They will confirm it and schedule a move-out inspection.', withdrawn: 'Your notice was withdrawn. Your lease continues as before.' })[req.query.moveout] || '', moveOutError: typeof req.query.moveout_error === 'string' ? req.query.moveout_error.slice(0, 300) : '', moveOutReasons: require('../lib/move-out').REASONS, moveOutNote: require('../lib/move-out').LEGAL_NOTE });
  });
  // Condition reports the tenant reviews and signs, and their deposit statement (lib/deposits).
  r.get('/portal/inspections/:id', (req, res, next) => {
    const D = require('../lib/deposits');
    const insp = D.reportsForResident(req.ax.userId).find((i) => i.id === id(req.params.id));
    if (!insp) return next();
    const before = D.moveInFor(insp);
    const items = maintenance.inspectionItems(insp.id).map((it) => ({ ...it, move_in: before ? before.at(it) : null }));
    res.render('ops/portal-report', { title: `${insp.kind === 'move_in' ? 'Move-in' : 'Move-out'} condition report`, insp, items, hasBefore: Boolean(before), error: typeof req.query.error === 'string' ? req.query.error.slice(0, 300) : '', signed: req.query.signed === '1' });
  });
  r.post('/portal/inspections/:id/sign', (req, res, next) => {
    const iid = id(req.params.id);
    try {
      const out = require('../lib/deposits').signReport(req.ax.userId, iid, { signed_name: req.body.signed_name, note: req.body.note });
      if (!out) return next();
      res.redirect(303, `/app/portal/inspections/${iid}?signed=1`);
    } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      res.redirect(303, `/app/portal/inspections/${iid}?error=${encodeURIComponent(e.message.slice(0, 300))}`);
    }
  });
  r.get('/portal/deposit/:id', (req, res, next) => {
    const D = require('../lib/deposits');
    const st = D.forResident(req.ax.userId).find((s) => s.id === id(req.params.id));
    if (!st) return next();
    res.render('ops/portal-deposit', { title: 'Security deposit statement', st, F: D.figures(st), note: D.LEGAL_NOTE });
  });
  // Notice to move out from the portal (lib/move-out).
  const moveOutPortal = (fn, done) => (req, res, next) => {
    const back = (q) => res.redirect(303, `/app/portal?${q}#move-out`);
    try {
      if (done === 'given' && req.body.confirm !== '1') return back(`moveout_error=${encodeURIComponent('Tick the box to confirm you are giving notice to move out.')}`);
      if (!fn(req)) return next();
      back(`moveout=${done}`);
    } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      back(`moveout_error=${encodeURIComponent(e.message.slice(0, 300))}`);
    }
  };
  r.post('/portal/move-out/:leaseId', moveOutPortal((req) => require('../lib/move-out').give(req.ax.userId, id(req.params.leaseId), req.body), 'given'));
  r.post('/portal/move-out/notice/:id/withdraw', moveOutPortal((req) => require('../lib/move-out').tenantWithdraw(req.ax.userId, id(req.params.id)), 'withdrawn'));
  // A tenant answers a lease renewal offer (lib/renewals.tenantAnswer).
  r.post('/portal/renewals/:id/:act(accept|decline)', (req, res, next) => {
    const back = (q) => res.redirect(303, `/app/portal?${q}#renewal`);
    try {
      if (req.params.act === 'accept' && req.body.agree !== '1') return back(`renewal_error=${encodeURIComponent('Tick the box to confirm you want to renew on these terms.')}`);
      const out = require('../lib/renewals').tenantAnswer(req.ax.userId, id(req.params.id), req.params.act, { note: String(req.body.note || ''), siteName });
      if (!out) return next();
      for (const l of out.links || []) require('../lib/mailer').queue({ to: l.email, kind: 'signature_request', subject: 'Please sign your renewed lease', body: `Hi ${l.name},\n\nThe renewed lease is ready to review and sign:\n${publicBaseUrl}/sign/${l.token}\n\nThe link is personal; do not forward it.` });
      back(`renewal=${req.params.act === 'decline' ? 'declined' : out.links ? 'accepted' : 'accepted_draft'}`);
    } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      back(`renewal_error=${encodeURIComponent(e.message.slice(0, 300))}`);
    }
  });
  // 1099s for vendors: consent to electronic delivery, and copies sent to them (lib/tax1099).
  r.post('/portal/tax-consent', wrap((req, res, next) => {
    const T = require('../lib/tax1099');
    const give = req.body.action === 'give';
    try { T.setConsent(id(req.body.vendor_id), req.ax.userId, give); } catch (e) { if (e.status === 404) return next(); throw e; }
    // Written confirmation either way (in the app and by email).
    notify.notify(req.ax.userId, {
      kind: 'tax_consent', title: give ? 'You will get your 1099s in your portal' : 'You will get your 1099s by mail',
      body: give ? 'You agreed to get your tax forms electronically. You can ask for paper or withdraw any time in your portal.' : 'You withdrew your consent to electronic tax forms. Forms not yet sent will come by mail.',
      link: '/app/portal#tax-forms', email: true,
    });
    res.redirect(303, `/app/portal?tax=${req.body.action === 'give' ? 'consent' : 'withdrawn'}#tax-forms`);
  }));
  r.get('/portal/tax-forms/:fid', (req, res, next) => {
    const c = require('../lib/tax1099').openForVendor(id(req.params.fid), req.ax.userId);
    if (!c) return next();
    res.set('cache-control', 'no-store').render('ops/tax-copy', { title: `Form 1099-NEC ${c.year}`, copies: [c], staffView: false });
  });

  // Autopay from a bank account (Stripe ACH; lib/autopay).
  const autopayBack = (res, q) => res.redirect(303, `/app/portal?${q}#autopay`);
  r.post('/portal/autopay', wrap(async (req, res, next) => {
    if (!req.ax.roles.has('resident')) return next();
    try {
      res.redirect(303, await require('../lib/autopay').startSetup(req.user, id(req.body.lease_id), req.body, { publicBaseUrl }));
    } catch (e) {
      if (![400, 404, 502, 503].includes(e.status)) throw e;
      autopayBack(res, `autopay_error=${encodeURIComponent(e.message)}`);
    }
  }));
  r.post('/portal/autopay/:eid/:action', (req, res, next) => {
    if (!['update', 'pause', 'resume', 'cancel'].includes(req.params.action)) return next();
    try {
      require('../lib/autopay').change(req.ax.userId, id(req.params.eid), req.params.action, req.body);
      autopayBack(res, 'autopay=changed');
    } catch (e) {
      if (e.status === 404) return next();
      if (e.status !== 400) return next(e);
      autopayBack(res, `autopay_error=${encodeURIComponent(e.message)}`);
    }
  });
  r.get('/autopay', (req, res, next) => {
    const C = require('../lib/collections');
    const pids = C.staffPropertyIds(req.ax);
    if (!pids.length) return next();
    res.render('ops/autopay', { title: 'Autopay', reg: require('../lib/autopay').register(pids), enabled: require('../lib/autopay').enabled() });
  });
  r.post('/portal/pay', wrap(async (req, res, next) => {
    const lease = R.get(req.ax, 'leases', id(req.body.lease_id));
    if (!lease || !req.ax.roles.has('resident')) return next();
    const amount = R.dollarsToCents(req.body.amount);
    const url = await platform.startCheckout({ leaseId: lease.id, userId: req.ax.userId, amountCents: amount, publicBaseUrl });
    res.redirect(303, url);
  }));

  // ---------------------------------------------------------- Integrations
  r.get('/integrations', (req, res) => {
    res.render('ops/integrations', {
      title: 'Integrations', tokens: platform.tokensFor(req.ax.userId), newToken: req.query.token || '', newSecret: req.query.secret || '',
      webhooks: req.ax.isAdmin ? platform.webhooks() : [], aiSettings: ai.settings(), aiUsage: req.ax.isAdmin ? ai.usageSummary(30) : [],
      stripe: platform.stripeEnabled(), smtp: Boolean(process.env.SMTP_URL), outbox: require('../lib/mailer').pending(),
      texts: { on: require('../lib/sms').enabled(), ...require('../lib/sms').summary() },
      bankFeeds: { on: require('../lib/bankfeed').enabled(), ...require('../lib/bankfeed').summary() },
      qbo: { on: require('../lib/qbo').enabled(), active: db.prepare("SELECT COUNT(*) AS n FROM accounting_connections WHERE provider = 'qbo' AND status = 'active'").get().n },
      xero: { on: require('../lib/xero').enabled(), active: db.prepare("SELECT COUNT(*) AS n FROM accounting_connections WHERE provider = 'xero' AND status = 'active'").get().n },
      postal: { on: require('../lib/mail').enabled(), ...require('../lib/mail').summary() },
      jobs: req.ax.isAdmin ? jobs.recent(25) : [], publicBaseUrl, events: R.ENUMS.wf_event.concat(['bill.approved', 'bill.paid']),
    });
  });
  r.post('/integrations/tokens', wrap((req, res) => {
    if (req.body.revoke) { platform.revokeToken(req.ax.userId, id(req.body.revoke)); return res.redirect(303, '/app/integrations'); }
    const token = platform.createToken(req.ax.userId, { name: req.body.name, scope: req.body.scope, days: req.body.days });
    res.redirect(303, `/app/integrations?token=${encodeURIComponent(token)}#tokens`);
  }));
  r.post('/integrations/webhooks', wrap((req, res) => {
    if (!req.ax.isAdmin) throw Object.assign(new Error('Only admins manage webhooks.'), { status: 403 });
    if (req.body.toggle) { db.prepare('UPDATE webhook_subscriptions SET active = 1 - active WHERE id = ?').run(id(req.body.toggle)); return res.redirect(303, '/app/integrations#webhooks'); }
    if (req.body.remove) { db.prepare('DELETE FROM webhook_subscriptions WHERE id = ?').run(id(req.body.remove)); return res.redirect(303, '/app/integrations#webhooks'); }
    const secret = platform.addWebhook(req.ax.userId, { url: req.body.url, events: req.body.events });
    res.redirect(303, `/app/integrations?secret=${encodeURIComponent(secret)}#webhooks`);
  }));
  r.post('/integrations/jobs', wrap(async (req, res) => {
    if (!req.ax.isAdmin) throw Object.assign(new Error('Only admins run jobs by hand.'), { status: 403 });
    await jobs.daily({ force: true });
    await jobs.frequent();
    res.redirect(303, '/app/integrations#jobs');
  }));

  // Certificates of insurance (COIs) for commercial tenants and vendors.
  const coi = require('../lib/coi');
  const kindType = { leases: 'lease', vendors: 'vendor' };
  const msg = (v) => (typeof v === 'string' ? v.slice(0, 300) : '');
  r.get('/insurance', wrap((req, res, next) => {
    const reg = coi.register(req.ax, { type: ['lease', 'vendor'].includes(req.query.type) ? req.query.type : '', state: String(req.query.state || ''), q: req.query.q });
    if (!reg.total && !isStaff(req.ax)) return next();
    res.render('ops/insurance', {
      title: 'Insurance certificates', reg, coi, f: { type: req.query.type || '', state: req.query.state || '', q: String(req.query.q || '').slice(0, 80) },
      defaults: { lease: coi.requirement('lease', 0), vendor: coi.requirement('vendor', 0) }, canDefaults: req.ax.isAdmin, saved: req.query.saved, error: msg(req.query.error),
    });
  }));
  r.post('/insurance/defaults/:type(lease|vendor)', wrap((req, res, next) => {
    if (!req.ax.isAdmin) return next();
    try { coi.saveRequirement(req.params.type, 0, req.body, req.ax.userId); } catch (err) {
      if (err.status !== 400) throw err;
      return res.redirect(303, `/app/insurance?error=${encodeURIComponent(err.message)}#defaults`);
    }
    res.redirect(303, '/app/insurance?saved=1#defaults');
  }));
  const holderFrom = (req) => {
    const hid = id(req.params.id);
    return hid ? coi.holder(kindType[req.params.kind], hid) : null;
  };
  r.get('/:kind(leases|vendors)/:id/insurance', wrap((req, res, next) => {
    const h = holderFrom(req);
    if (!h) return next();
    const manage = coi.canManage(req.ax, h);
    const view = manage || coi.canView(req.ax, h);
    const mine = coi.isHolder(req.ax, h);
    if (!view && !mine) return next();
    const certs = coi.certificates(h.type, h.id);
    res.render('ops/coi', {
      title: `Insurance · ${h.name}`, h, coi, certs, req_: coi.requirement(h.type, h.id), st: coi.status(h, { certs }),
      manage, view, mine, saved: req.query.saved, error: msg(req.query.error),
    });
  }));
  const holderAction = (fn, { holderMay = false } = {}) => wrap((req, res, next) => {
    const h = holderFrom(req);
    if (!h) return next();
    const manage = coi.canManage(req.ax, h);
    if (!manage && !(holderMay && coi.isHolder(req.ax, h))) return next();
    const back = `/app/${req.params.kind}/${h.id}/insurance`;
    try { fn(h, req, manage); } catch (err) {
      if (err.status !== 400) throw err;
      return res.redirect(303, `${back}?error=${encodeURIComponent(err.message)}`);
    }
    res.redirect(303, `${back}?saved=1`);
  });
  r.post('/:kind(leases|vendors)/:id/insurance', upload.single('file'), holderAction((h, req, manage) => {
    if (!manage && !req.file) throw Object.assign(new Error('Attach the certificate (PDF or photo).'), { status: 400 });
    const cid = coi.addCertificate({ type: h.type, id: h.id, body: req.body, file: req.file || null, userId: req.ax.userId, accept: manage && req.body.accept === '1' });
    if (!manage) {
      for (const uid of db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((x) => x.id).concat(h.property_id ? db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(h.property_id).map((x) => x.user_id) : [])) {
        notify.notify(uid, { kind: 'coi_received', title: `New certificate of insurance to review: ${h.name}`, body: h.sub, link: h.href, dedupeKey: `coi-received:${cid}:${uid}` });
      }
    }
  }, { holderMay: true }));
  r.post('/:kind(leases|vendors)/:id/insurance/requirements', holderAction((h, req) => coi.saveRequirement(h.type, h.id, req.body, req.ax.userId)));
  r.post('/:kind(leases|vendors)/:id/insurance/requirements/reset', holderAction((h) => coi.resetRequirement(h.type, h.id)));
  r.post('/insurance/certificates/:cid/:decision(accept|reject)', wrap((req, res, next) => {
    const c = coi.getCertificate(id(req.params.cid));
    const h = c && coi.holder(c.holder_type, c.holder_id);
    if (!h) return next();
    const kind = h.type === 'lease' ? 'leases' : 'vendors';
    if (!coi.canManage(R.gate(req.ax, h.type === 'lease' ? 'leasing' : 'maintenance', 'edit'), h)) return next();
    try { coi.review(c.id, req.params.decision === 'accept' ? 'accepted' : 'rejected', req.body.note, req.ax.userId); } catch (err) {
      if (err.status !== 400) throw err;
      return res.redirect(303, `/app/${kind}/${h.id}/insurance?error=${encodeURIComponent(err.message)}`);
    }
    res.redirect(303, `/app/${kind}/${h.id}/insurance?saved=1`);
  }));
  r.get('/insurance/certificates/:cid/file', wrap((req, res, next) => {
    const c = coi.getCertificate(id(req.params.cid));
    const h = c && coi.holder(c.holder_type, c.holder_id);
    if (!h || !c.attachment_id) return next();
    const sectionAx = R.gate(req.ax, h.type === 'lease' ? 'leasing' : 'maintenance');
    if (!coi.canView(sectionAx, h) && !coi.isHolder(req.ax, h)) return next();
    const a = db.prepare('SELECT * FROM attachments WHERE id = ?').get(c.attachment_id);
    if (!a) return next();
    res.set('Content-Disposition', `inline; filename="${a.original_name.replace(/[^\w.-]/g, '_')}"`).set('Cache-Control', 'private, no-store').type(a.mime_type).sendFile(aiTools.attachmentPath(a));
  }));

  return r;
};

/** Active leases the user can see, labelled with property and unit. */
function leaseOptions(ax) {
  const rows = R.list(ax, 'leases', { status: 'active', per_page: 100 }).data;
  const q = db.prepare('SELECT u.unit_number, p.name FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = ?');
  return rows.map((l) => { const u = q.get(l.unit_id); return { ...l, unit_label: u ? `${u.name} · ${u.unit_number}` : `unit ${l.unit_id}` }; });
}

/** Which hub pages a user's roles open. */
function hubsFor(ax) {
  const can = (section) => isStaff(R.gate(ax, section, 'view'));
  const owner = ax.roles.has('owner');
  const out = [];
  if (can('reports') || owner) out.push(['/app/dashboard', 'KPI dashboard']);
  if (ax.roles.has('resident') || owner || ax.roles.has('vendor')) out.push(['/app/portal', 'My portal']);
  if (can('accounting')) out.push(['/app/accounting', 'Accounting'], ['/app/accounting/chart', 'Chart of accounts']);
  if (require('../lib/collections').canUseRegister(ax)) out.push(['/app/collections', 'Collections'], ['/app/autopay', 'Autopay']);
  if (can('leasing')) out.push(['/app/leasing', 'Leasing']);
  if (can('maintenance')) out.push(['/app/maintenance', 'Maintenance'], ['/app/maintenance/sla', 'Repair time targets']);
  if (can('leasing') || can('maintenance')) out.push(['/app/insurance', 'Insurance (COIs)']);
  if (require('../lib/violations').canUseRegister(ax)) out.push(['/app/violations', 'Violations'], ['/app/violations/rules', 'Association rules']);
  if (can('marketing')) out.push(['/app/marketing', 'Marketing']);
  if (can('reports') || owner) out.push(['/app/reports', 'Reports'], ['/app/insights', 'Insights']);
  if (can('accounting') || owner) out.push(['/app/accounting/statements', 'Statements'], ['/app/accounting/books', 'Books by entity'], ['/app/accounting/recurring', 'Recurring charges'], ['/app/accounting/owner-statement', 'Owner statements']);
  if (require('../lib/calendar').canUse(ax)) out.push(['/app/calendar', 'Calendar']);
  out.push(['/app/messages', 'Messages'], ['/app/notifications', 'Notifications'], ['/app/approvals', 'Approvals'], ['/app/integrations', 'API & integrations']);
  if (ax.isAdmin) out.push(['/app/settings/team', 'Team & roles'], ['/app/settings/history', 'Change history'], ['/app/settings/backups', 'Backups']);
  if (ax.isAdmin || ax.level('settings') === 'edit') out.push(['/app/settings/custom-fields', 'Custom fields']);
  return out;
}
module.exports.hubsFor = hubsFor;
module.exports.managedIds = managedIds;
