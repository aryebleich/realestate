'use strict';
// Settings > Team & roles (admins only): who is on staff, which role each
// person has, and custom roles with per-section permissions.

const express = require('express');
const staff = require('../lib/staff');
const ROLES = require('../lib/roles');
const { db } = require('../db');

const id = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

module.exports = function teamRouter() {
  const r = express.Router();
  r.use('/settings/team', (req, res, next) => (req.ax.isAdmin ? next() : next('router')));

  const render = (req, res, { errors = [], status = 200, editing = null, values = null } = {}) => {
    const team = staff.listTeam();
    const onTeam = new Set(team.map((m) => m.id));
    res.status(status).render('app/team', {
      title: 'Staff & permissions', team, roles: staff.listRoles(), sections: ROLES.SECTIONS, levels: ROLES.LEVELS,
      candidates: db.prepare("SELECT id, display_name, email FROM users WHERE role != 'admin' ORDER BY display_name").all().filter((u) => !onTeam.has(u.id)),
      errors, editing, values, saved: req.query.saved === '1',
    });
  };
  const fail = (req, res, e, extra = {}) => {
    if (e.status && e.status < 500) return render(req, res, { errors: e.errors || [e.message], status: e.status, ...extra });
    if (e.errors) return render(req, res, { errors: e.errors, status: 400, ...extra });
    throw e;
  };
  const done = (res) => res.redirect(303, '/app/settings/team?saved=1');

  r.get('/settings/team', (req, res) => {
    const editing = req.query.role === 'new' ? { id: null } : staff.getRole(id(req.query.role));
    const copy = staff.getRole(id(req.query.copy));
    const values = copy ? { name: `${copy.name} (copy)`, description: copy.description, permissions: copy.permissions } : null;
    render(req, res, { editing: copy ? { id: null } : editing, values });
  });
  r.post('/settings/team/members', (req, res) => {
    try { staff.assign(req.ax, id(req.body.user_id), req.body); done(res); } catch (e) { fail(req, res, e); }
  });
  r.post('/settings/team/members/:uid/remove', (req, res) => {
    try { staff.removeFromTeam(req.ax, id(req.params.uid)); done(res); } catch (e) { fail(req, res, e); }
  });
  r.post('/settings/team/roles', (req, res) => {
    try { staff.saveRole(req.ax, null, req.body); done(res); } catch (e) { fail(req, res, e, { editing: { id: null }, values: req.body }); }
  });
  r.post('/settings/team/roles/:rid', (req, res) => {
    try { staff.saveRole(req.ax, id(req.params.rid), req.body); done(res); } catch (e) { fail(req, res, e, { editing: staff.getRole(id(req.params.rid)), values: req.body }); }
  });
  r.post('/settings/team/roles/:rid/delete', (req, res) => {
    try { staff.deleteRole(req.ax, id(req.params.rid)); done(res); } catch (e) { fail(req, res, e); }
  });
  return r;
};
