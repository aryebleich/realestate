'use strict';
// Settings > Backups (admins only): the database backups, back up now, check
// one (a restore test) and download one. Restoring is done on the server
// (scripts/restore.js), never from the browser.

const express = require('express');
const B = require('../lib/backup');

module.exports = function backupsRouter() {
  const r = express.Router();
  r.use('/settings/backups', (req, res, next) => (req.ax.isAdmin ? next() : next('router')));
  const back = (res, q) => res.redirect(303, `/app/settings/backups?${q}`);
  const msg = (v) => (typeof v === 'string' ? v.slice(0, 300) : '');

  r.get('/settings/backups', (req, res) => {
    res.set('Cache-Control', 'no-store').render('app/backups', {
      title: 'Backups', s: B.summary(), K: B.KEEP, done: msg(req.query.done), error: msg(req.query.error),
      jobs: require('../db').db.prepare("SELECT * FROM job_runs WHERE job IN ('backup', 'backup_restore_test') ORDER BY id DESC LIMIT 5").all(),
    });
  });
  r.post('/settings/backups', async (req, res, next) => {
    try {
      const info = await B.create({ kind: 'manual' });
      B.rotate();
      back(res, `done=${encodeURIComponent(`Backup made and checked: ${info.name}`)}`);
    } catch (e) { console.error(`[backup] manual backup failed: ${e.message}`); back(res, `error=${encodeURIComponent('The backup failed. See the server log.')}`); }
  });
  r.post('/settings/backups/:name/check', async (req, res, next) => {
    try {
      const out = await B.verify(req.params.name);
      back(res, out.ok ? `done=${encodeURIComponent(`${req.params.name} opens and passes the integrity check.`)}` : `error=${encodeURIComponent(`${req.params.name} failed its check: ${out.integrity}`)}`);
    } catch (e) { if (e.status === 404) return next(); next(e); }
  });
  r.get('/settings/backups/:name/download', (req, res, next) => {
    const file = B.resolve(req.params.name);
    if (!file) return next();
    res.set('Cache-Control', 'no-store').download(file, req.params.name);
  });
  return r;
};
