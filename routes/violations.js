'use strict';
// HOA and association violations: register, new violation, rule library,
// violation page (timeline, notices, hearing, fines, files) and notice letters.
// Access comes from lib/violations (the "HOA & violations" staff section,
// owners read-only, residents on the account see the shared timeline).

const express = require('express');
const multer = require('multer');
const store = require('../db');
const { db } = store;
const R = require('../lib/resources');
const V = require('../lib/violations');
const aiTools = require('../lib/ai-tools');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const id = (v) => (/^\d+$/.test(String(v)) ? Number(v) : -1);
const msg = (v) => (typeof v === 'string' ? v.slice(0, 400) : '');

module.exports = function violationsRouter() {
  const r = express.Router();

  const back = (res, vid, q, hash = '') => res.redirect(303, `/app/violations/${vid}${q ? `?${q}` : ''}${hash}`);
  const fail = (res, vid, e) => back(res, vid, `error=${encodeURIComponent(e.message.slice(0, 300))}`);
  // Runs a change; 400/403/404 from lib/violations become a message on the page.
  const change = (fn, hash = '') => (req, res, next) => {
    const v = V.get(id(req.params.id));
    if (!v || !V.accessTo(req.ax, v)) return next();
    try {
      fn(v, req);
      back(res, v.id, 'saved=1', hash);
    } catch (e) {
      if (![400, 403, 404].includes(e.status)) return next(e);
      fail(res, v.id, e);
    }
  };

  // ------------------------------------------------------------ register
  r.get('/violations', (req, res, next) => {
    if (!V.canUseRegister(req.ax)) return next();
    const f = { status: ['open', 'overdue', 'hearing', 'closed', 'all'].includes(req.query.status) ? req.query.status : 'open', property_id: id(req.query.property_id) > 0 ? id(req.query.property_id) : '', q: String(req.query.q || '').slice(0, 80) };
    const reg = V.register(req.ax, { ...f, page: req.query.page });
    res.render('hoa/violations', {
      title: 'Violations', reg, f, V,
      canCreate: reg.properties.some((p) => V.canManage(req.ax, p.id)), error: msg(req.query.error),
    });
  });

  r.get('/violations/new', (req, res, next) => {
    if (!V.canUseRegister(req.ax)) return next();
    const props = V.register(req.ax, { status: 'all' }).properties.filter((p) => V.canManage(req.ax, p.id));
    if (!props.length) return next();
    const pid = props.some((p) => p.id === id(req.query.property_id)) ? id(req.query.property_id) : (props.length === 1 ? props[0].id : null);
    const units = pid ? db.prepare(`SELECT u.id, u.unit_number,
        (SELECT l.id FROM leases l WHERE l.unit_id = u.id AND l.status IN ('active', 'notice', 'pending_signature') ORDER BY l.start_date DESC LIMIT 1) AS lease_id,
        (SELECT group_concat(TRIM(COALESCE(rs.first_name, '') || ' ' || COALESCE(rs.last_name, '')), ', ') FROM lease_residents lr JOIN residents rs ON rs.id = lr.resident_id
          WHERE lr.lease_id = (SELECT l.id FROM leases l WHERE l.unit_id = u.id AND l.status IN ('active', 'notice', 'pending_signature') ORDER BY l.start_date DESC LIMIT 1)) AS people
      FROM units u WHERE u.property_id = ? ORDER BY u.unit_number`).all(pid) : [];
    res.render('hoa/violation-new', {
      title: 'New violation', props, pid, units, rules: pid ? V.rulesFor(pid) : [], values: {}, errors: [],
      today: V.today(), error: msg(req.query.error), unitId: id(req.query.unit_id) > 0 ? id(req.query.unit_id) : null,
    });
  });

  r.post('/violations', (req, res, next) => {
    try {
      const vid = V.open(req.ax, req.body);
      res.redirect(303, `/app/violations/${vid}?saved=1`);
    } catch (e) {
      if (e.status === 403 && !V.canUseRegister(req.ax)) return next();
      if (![400, 403].includes(e.status)) return next(e);
      res.redirect(303, `/app/violations/new?property_id=${id(req.body.property_id)}&error=${encodeURIComponent(e.message)}`);
    }
  });

  // ------------------------------------------------------------ rules
  r.get('/violations/rules', (req, res, next) => {
    if (!V.canUseRegister(req.ax)) return next();
    const props = V.register(req.ax, { status: 'all' }).properties;
    res.render('hoa/rules', {
      title: 'Association rules', rules: V.allRules(req.ax), props: props.filter((p) => V.canManage(req.ax, p.id)),
      canEdit: (rule) => V.canEditRule(req.ax, rule.property_id), isAdmin: req.ax.isAdmin, usd: V.usd,
      saved: req.query.saved === '1', error: msg(req.query.error),
    });
  });
  const ruleSave = (getId) => (req, res, next) => {
    if (!V.canUseRegister(req.ax)) return next();
    try {
      V.saveRule(req.ax, req.body, getId(req));
      res.redirect(303, '/app/violations/rules?saved=1');
    } catch (e) {
      if (![400, 403, 404].includes(e.status)) return next(e);
      res.redirect(303, `/app/violations/rules?error=${encodeURIComponent(e.message)}`);
    }
  };
  r.post('/violations/rules', ruleSave(() => null));
  r.post('/violations/rules/:rid(\\d+)', ruleSave((req) => Number(req.params.rid)));

  // ------------------------------------------------------------ one violation
  r.get('/violations/:id(\\d+)', (req, res, next) => {
    const v = V.get(id(req.params.id));
    const access = V.accessTo(req.ax, v);
    if (!access) return next();
    const staff = access !== 'resident';
    const evs = V.events(v.id, { shared: !staff });
    const files = db.prepare(`SELECT * FROM attachments WHERE entity_type = 'violation' AND entity_id = ?${staff ? '' : " AND visibility = 'shared'"} ORDER BY id`).all(v.id);
    res.render('hoa/violation', {
      title: v.title, v, evs, files, access, V,
      who: V.recipientName(v), hasAccounts: V.recipients(v).some((x) => x.user_id),
      fineBlock: access === 'manage' ? V.fineCheck(v, V.events(v.id)) : null,
      voided: new Set(evs.filter((e) => e.kind === 'fine_void').map((e) => e.charge_id)),
      hearingSet: evs.some((e) => e.kind === 'hearing_scheduled'),
      saved: req.query.saved === '1', error: msg(req.query.error),
    });
  });

  r.post('/violations/:id(\\d+)/notice', change((v, req) => {
    if (V.accessTo(req.ax, v) !== 'manage') throw Object.assign(new Error('Not allowed.'), { status: 403 });
    V.sendNotice(req.ax, v.id, { level: req.body.level, body: req.body.body, cure_by: req.body.cure_by });
  }, '#timeline'));
  r.post('/violations/:id(\\d+)/hearing', change((v, req) => V.scheduleHearing(req.ax, v.id, { hearing_at: req.body.hearing_at, place: req.body.place, body: req.body.body }), '#timeline'));
  r.post('/violations/:id(\\d+)/hearing-outcome', change((v, req) => V.recordHearing(req.ax, v.id, { outcome: req.body.outcome, body: req.body.body }), '#timeline'));
  r.post('/violations/:id(\\d+)/fine', change((v, req) => V.fine(req.ax, v.id, { amount: req.body.amount, due_date: req.body.due_date, body: req.body.body }), '#timeline'));
  r.post('/violations/:id(\\d+)/fines/:eid(\\d+)/void', change((v, req) => V.voidFine(req.ax, v.id, Number(req.params.eid), { body: req.body.body }), '#timeline'));
  r.post('/violations/:id(\\d+)/act/:action(cured|not_cured|dismiss|close|reopen|note)', change((v, req) => V.act(req.ax, v.id, req.params.action, {
    body: req.body.body, cure_by: req.body.cure_by, shared: req.body.internal !== '1',
  }), '#timeline'));
  r.post('/violations/:id(\\d+)/respond', change((v, req) => V.respond(req.ax, v.id, req.body.body), '#timeline'));

  // Photos and documents (evidence from the team, replies from residents).
  r.post('/violations/:id(\\d+)/files', upload.single('file'), change((v, req) => {
    const access = V.accessTo(req.ax, v);
    if (access === 'view') throw Object.assign(new Error('Your role can read violations but not change them.'), { status: 403 });
    if (!req.file) throw Object.assign(new Error('Choose a photo or PDF to upload.'), { status: 400 });
    aiTools.saveAttachment({
      entityType: 'violation', entityId: v.id, file: req.file, userId: req.ax.userId,
      title: String(req.body.title || '').trim().slice(0, 200) || req.file.originalname,
      visibility: access === 'manage' && req.body.internal === '1' ? 'internal' : 'shared',
    });
  }, '#files'));
  r.get('/violations/:id(\\d+)/files/:aid(\\d+)', (req, res, next) => {
    const v = V.get(id(req.params.id));
    const access = V.accessTo(req.ax, v);
    if (!access) return next();
    const a = db.prepare("SELECT * FROM attachments WHERE id = ? AND entity_type = 'violation' AND entity_id = ?").get(id(req.params.aid), v.id);
    if (!a || (access === 'resident' && a.visibility !== 'shared')) return next();
    res.set('Content-Disposition', `inline; filename="${a.original_name.replace(/[^\w.-]/g, '_')}"`).set('Cache-Control', 'private, no-store')
      .set('X-Content-Type-Options', 'nosniff').type(a.mime_type).sendFile(aiTools.attachmentPath(a));
  });

  // A notice letter, ready to print or save as PDF.
  r.get('/violations/:id(\\d+)/letters/:eid(\\d+)', (req, res, next) => {
    const v = V.get(id(req.params.id));
    const access = V.accessTo(req.ax, v);
    if (!access) return next();
    const e = db.prepare("SELECT * FROM violation_events WHERE id = ? AND violation_id = ? AND kind = 'notice'").get(id(req.params.eid), v.id);
    if (!e || (access === 'resident' && !e.shared)) return next();
    res.render('hoa/letter', { title: `${V.NOTICES[e.notice_level || 1].name} · ${v.title}`, v, e, L: V.letter(v, e), who: V.recipientName(v), staff: access !== 'resident', V });
  });

  return r;
};
