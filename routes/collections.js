'use strict';
// Tenant debt collection: the register of past-due leases and open cases,
// the case page (timeline, contacts, promise to pay, stage and next action,
// payment plan, write-offs, close and reopen). Access comes from
// lib/collections: the "Accounting" staff section for the lease's property.

const express = require('express');
const C = require('../lib/collections');

const id = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : -1);
const msg = (v) => (typeof v === 'string' ? v.slice(0, 400) : '');

module.exports = function collectionsRouter() {
  const r = express.Router();
  // Amounts here are in cents (the site-wide usd helper formats whole dollars).
  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  r.use('/collections', (req, res, next) => { res.locals.usd = (c) => (c === null || c === undefined ? '—' : money.format(c / 100)); next(); });
  const back = (res, cid, q = 'saved=1', hash = '') => res.redirect(303, `/app/collections/${cid}${q ? `?${q}` : ''}${hash}`);
  // Runs a change on a case; 400/403/404 become a message on the case page.
  const change = (fn, hash = '') => (req, res, next) => {
    const c = C.getCase(id(req.params.id));
    if (!c || !C.canView(req.ax, c.property_id)) return next();
    try {
      fn(c, req);
      back(res, c.id, 'saved=1', hash);
    } catch (e) {
      if (![400, 403, 404].includes(e.status)) return next(e);
      back(res, c.id, `error=${encodeURIComponent(e.message.slice(0, 300))}`, hash);
    }
  };

  r.get('/collections', (req, res, next) => {
    if (!C.canUseRegister(req.ax)) return next();
    const f = {
      stage: ['', 'none', 'behind', 'closed', ...C.STAGES].includes(req.query.stage) ? req.query.stage || '' : '',
      property_id: id(req.query.property_id) > 0 ? id(req.query.property_id) : '',
      q: String(req.query.q || '').slice(0, 80),
      min_days: [0, 30, 60, 90].includes(Number(req.query.min_days)) ? Number(req.query.min_days) : 0,
    };
    const reg = C.register(req.ax, f);
    if (req.query.format === 'csv') {
      const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const rows = [['Property', 'Unit', 'Tenants', 'Past due', 'Balance', 'Days late', 'Stage', 'Next step', 'Next step date', 'Agency']];
      for (const x of reg.rows) rows.push([x.lease.property_name, x.lease.unit_number, x.lease.tenants, (x.past_due_cents / 100).toFixed(2), (x.balance_cents / 100).toFixed(2), x.days_late, x.kase ? C.STAGE_LABEL[x.kase.stage] : 'No case', x.kase?.next_action || '', x.kase?.next_action_on || '', x.kase?.agency_name || '']);
      return res.set('Content-Type', 'text/csv; charset=utf-8').attachment('late-rent.csv').send(rows.map((r2) => r2.map(cell).join(',')).join('\r\n'));
    }
    res.render('collections/index', { title: 'Late rent', reg, f, C, error: msg(req.query.error), canManageAny: reg.props.some((p) => C.canManage(req.ax, p.id)), canManage: (pid) => C.canManage(req.ax, pid) });
  });

  r.post('/collections', (req, res, next) => {
    const leaseId = id(req.body.lease_id);
    const l = C.leaseInfo(leaseId);
    if (!l || !C.canView(req.ax, l.property_id)) return next();
    try {
      back(res, C.open(req.ax, leaseId, { note: req.body.note }), '');
    } catch (e) {
      if (![400, 403].includes(e.status)) return next(e);
      res.redirect(303, `/app/collections?error=${encodeURIComponent(e.message)}`);
    }
  });

  r.get('/collections/:id', (req, res, next) => {
    const d = C.detail(id(req.params.id));
    if (!d || !C.canView(req.ax, d.kase.property_id)) return next();
    res.render('collections/case', {
      title: `Late rent · ${d.lease.property_name} unit ${d.lease.unit_number}`, d, C,
      canManage: C.canManage(req.ax, d.kase.property_id), today: C.today(),
      saved: req.query.saved === '1', error: msg(req.query.error), mailed: msg(req.query.mailed),
      M: require('../lib/mail'),
    });
  });

  r.post('/collections/:id/log', change((c, req) => C.log(req.ax, c.id, req.body), '#timeline'));
  r.post('/collections/:id/update', change((c, req) => C.update(req.ax, c.id, {
    stage: req.body.stage, next_action_on: req.body.next_action_on, next_action: req.body.next_action, assigned_to: req.body.assigned_to,
  })));
  r.post('/collections/:id/plan', change((c, req) => C.createPlan(req.ax, c.id, { ...req.body, include_current: req.body.include_current === '1' }), '#plan'));
  r.post('/collections/:id/plan/:pid/stop', change((c, req) => {
    const p = C.plansFor(c.lease_id).find((x) => x.plan.id === id(req.params.pid));
    if (!p) throw Object.assign(new Error('Plan not found.'), { status: 404 });
    C.stopPlan(req.ax, p.plan.id, req.body);
  }, '#plan'));
  r.post('/collections/:id/write-off', change((c, req) => C.writeOff(req.ax, c.id, req.body), '#write-off'));
  r.post('/collections/:id/write-off/:cid/void', change((c, req) => C.voidWriteOff(req.ax, c.id, id(req.params.cid)), '#write-off'));
  r.post('/collections/:id/close', change((c, req) => C.close(req.ax, c.id, req.body)));
  r.post('/collections/:id/reopen', change((c, req) => C.reopen(req.ax, c.id)));

  // Letters: staff send them from the case; the tenant on the lease reads them too.
  r.post('/collections/:id/letter', change((c, req) => C.sendLetter(req.ax, c.id, req.body), '#letters'));
  r.get('/collections/:id/letter-preview', (req, res, next) => {
    const c = C.getCase(id(req.params.id));
    if (!c || !C.canView(req.ax, c.property_id)) return next();
    const kind = C.LETTERS[req.query.kind] ? req.query.kind : 'reminder';
    const payBy = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.pay_by || '')) ? req.query.pay_by : C.addDays(C.today(), C.LETTERS[kind].days);
    const { text, amount_cents } = C.letterText(c.id, kind, payBy);
    res.render('collections/letter', { title: `${C.LETTERS[kind].name} (preview)`, C, kase: c, head: C.letterHead(c.id), letter: { kind, pay_by: payBy, amount_cents, body: text, created_at: null }, staffView: true, preview: true });
  });
  r.get('/collections/letters/:lid', (req, res, next) => {
    const letter = C.getLetter(id(req.params.lid));
    if (!letter || !C.canReadLetter(req.ax, letter)) return next();
    const kase = C.getCase(letter.case_id);
    res.render('collections/letter', { title: C.LETTERS[letter.kind].name, C, kase, head: C.letterHead(kase.id), letter, staffView: C.canView(req.ax, kase.property_id), preview: false });
  });

  // Mail a saved letter by post (lib/mail, Lob). Same access as sending it.
  const mailDo = (fn) => async (req, res, next) => {
    const c = C.getCase(id(req.params.id));
    if (!c || !C.canView(req.ax, c.property_id)) return next();
    try {
      if (!C.canManage(req.ax, c.property_id)) throw Object.assign(new Error('Only staff with accounting edit access to this property can mail letters.'), { status: 403 });
      const done = await fn(c, req);
      back(res, c.id, `mailed=${encodeURIComponent(done)}`, '#letters');
    } catch (e) {
      if (![400, 403, 404, 502].includes(e.status)) return next(e);
      back(res, c.id, `error=${encodeURIComponent(e.message.slice(0, 300))}`, '#letters');
    }
  };
  r.post('/collections/:id/letters/:lid/mail', mailDo(async (c, req) => {
    const letter = C.getLetter(id(req.params.lid));
    if (!letter || letter.case_id !== c.id) throw Object.assign(new Error('No such letter.'), { status: 404 });
    const p = await require('../lib/mail').send('collection_letter', letter.id, { mail_type: req.body.mail_type }, req.ax);
    return p.expected_on ? `Sent to the printer; expected to arrive ${p.expected_on}.` : 'Sent to the printer.';
  }));
  r.post('/collections/:id/mail/:pid/cancel', mailDo(async (c, req) => {
    const M = require('../lib/mail');
    const p = M.getPiece(id(req.params.pid));
    const letter = p && p.source === 'collection_letter' ? C.getLetter(p.source_id) : null;
    if (!letter || letter.case_id !== c.id) throw Object.assign(new Error('No such letter.'), { status: 404 });
    await M.cancel(p.id);
    return 'Mailing cancelled.';
  }));

  // Collection agency: refer, recall, and the file to send them.
  r.post('/collections/:id/agency', change((c, req) => C.referToAgency(req.ax, c.id, req.body), '#agency'));
  r.post('/collections/:id/agency/recall', change((c, req) => C.recallFromAgency(req.ax, c.id, req.body), '#agency'));
  r.get('/collections/:id/agency.csv', (req, res, next) => {
    const c = C.getCase(id(req.params.id));
    if (!c || !C.canView(req.ax, c.property_id)) return next();
    res.set('Content-Type', 'text/csv; charset=utf-8').attachment(`collection-case-${c.id}.csv`).send(C.agencyCsv(c.id));
  });
  r.post('/collections/:id/settle', change((c, req) => C.settle(req.ax, c.id, req.body)));

  // A tenant asks for a payment plan from the portal.
  r.post('/collections/request', (req, res, next) => {
    try {
      C.requestPlan(req.ax.userId, id(req.body.lease_id), req.body);
      res.redirect(303, '/app/portal?plan_requested=1#plan-request');
    } catch (e) {
      if (e.status !== 400) return next(e);
      res.redirect(303, `/app/portal?plan_error=${encodeURIComponent(e.message.slice(0, 300))}#plan-request`);
    }
  });

  return r;
};
