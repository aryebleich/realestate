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
    res.render('collections/index', { title: 'Collections', reg, f, C, error: msg(req.query.error), canManageAny: reg.props.some((p) => C.canManage(req.ax, p.id)), canManage: (pid) => C.canManage(req.ax, pid) });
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
      title: `Collections · ${d.lease.property_name} unit ${d.lease.unit_number}`, d, C,
      canManage: C.canManage(req.ax, d.kase.property_id), today: C.today(),
      saved: req.query.saved === '1', error: msg(req.query.error),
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

  return r;
};
