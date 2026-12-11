'use strict';
// Settings > Change history (admins only): the audit log, searchable, with a
// CSV export and a check that the tamper-evident hash chain is intact.

const express = require('express');
const H = require('../lib/audit-history');

module.exports = function historyRouter() {
  const r = express.Router();
  r.get('/settings/history', (req, res, next) => {
    if (!H.canView(req.ax)) return next();
    const f = H.filters(req.query);
    if (req.query.format === 'csv') {
      return res.set('Content-Type', 'text/csv; charset=utf-8').set('Cache-Control', 'no-store').attachment('change-history.csv').send(H.csv(f));
    }
    const result = H.search(f);
    const query = Object.fromEntries(Object.entries(f).filter(([k, v]) => k !== 'page' && v !== ''));
    res.set('Cache-Control', 'no-store').render('app/history', {
      title: 'Change history', f, query, result, H, types: H.types(), people: H.people(),
      check: req.query.verify === '1' ? H.verify() : null,
    });
  });
  return r;
};
