'use strict';
// REST API v1 for the property-management platform.
//
//   GET    /api/v1                        machine-readable description of every resource
//   GET    /api/v1/me                     the caller, their roles and headline numbers
//   GET    /api/v1/:resource              list (filters: any ref/enum field, q, page, per_page)
//   POST   /api/v1/:resource              create
//   GET    /api/v1/:resource/:id          read one
//   PATCH  /api/v1/:resource/:id          update some fields
//   DELETE /api/v1/:resource/:id          delete (where the policy allows)
//   GET    /api/v1/:resource/:id/audit    change history (audited resources; admins and managers)
//   GET|POST /api/v1/leases/:id/residents,      DELETE /api/v1/leases/:id/residents/:residentId
//   GET|POST /api/v1/properties/:id/owners,     DELETE /api/v1/properties/:id/owners/:ownerId
//   /api/v1/mls/...                       MLS listings, market, comps, feeds, saved searches (routes/api-mls.js)
//
// Every request needs a signed-in session. Writes must be JSON (which browsers
// cannot send cross-site without CORS, and CORS is not enabled). Records
// outside the caller's scope answer 404. Money is integer cents.

const express = require('express');
const R = require('../lib/resources');
const apiMls = require('./api-mls');

module.exports = function apiV1({ requireUser, mls }) {
  const api = express.Router();
  api.use(requireUser);
  api.use((req, res, next) => {
    if (['POST', 'PATCH', 'PUT'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'Send JSON (Content-Type: application/json).' });
    }
    req.ax = R.accessFor(req.user);
    next();
  });
  api.use(express.json({ limit: '100kb' }));

  const id = (v) => (/^\d{1,15}$/.test(v) ? Number(v) : null);
  const notFound = (res) => res.status(404).json({ error: 'Not found' });

  api.get('/', (req, res) => res.json({ version: 1, money: 'integer cents', resources: R.schema() }));

  api.get('/me', (req, res) => {
    const { id: uid, email, display_name: displayName, role } = req.user;
    res.json({
      id: uid, email, display_name: displayName,
      roles: [...(req.ax.isAdmin ? ['admin'] : []), ...req.ax.roles],
      overview: R.overview(req.ax),
    });
  });

  // ----- MLS -----
  api.use('/mls', apiMls({ mls }));

  // ----- join tables -----
  api.get('/leases/:id/residents', (req, res) => {
    const rows = R.leaseResidents(req.ax, id(req.params.id));
    return rows ? res.json({ data: rows }) : notFound(res);
  });
  api.post('/leases/:id/residents', (req, res) => {
    const rows = R.addLeaseResident(req.ax, id(req.params.id), req.body || {});
    return rows ? res.status(201).json({ data: rows }) : notFound(res);
  });
  api.delete('/leases/:id/residents/:residentId', (req, res) => {
    const rows = R.removeLeaseResident(req.ax, id(req.params.id), id(req.params.residentId));
    return rows ? res.json({ data: rows }) : notFound(res);
  });
  api.get('/properties/:id/owners', (req, res) => {
    const rows = R.propertyOwners(req.ax, id(req.params.id));
    return rows ? res.json({ data: rows }) : notFound(res);
  });
  api.post('/properties/:id/owners', (req, res) => {
    const rows = R.setPropertyOwner(req.ax, id(req.params.id), req.body || {});
    return rows ? res.status(201).json({ data: rows }) : notFound(res);
  });
  api.delete('/properties/:id/owners/:ownerId', (req, res) => {
    const rows = R.removePropertyOwner(req.ax, id(req.params.id), id(req.params.ownerId));
    return rows ? res.json({ data: rows }) : notFound(res);
  });

  // ----- generic resources -----
  api.param('resource', (req, res, next, name) => {
    req.def = R.getDef(name);
    return req.def ? next() : notFound(res);
  });

  api.get('/:resource', (req, res) => {
    const result = R.list(req.ax, req.def.name, req.query);
    result.data = result.data.map((row) => R.present(req.ax, req.def.name, row));
    res.json(result);
  });

  api.post('/:resource', (req, res) => {
    const row = R.create(req.ax, req.def.name, req.body);
    res.status(201).location(`/api/v1/${req.def.name}/${row.id}`).json({ data: R.present(req.ax, req.def.name, row) });
  });

  api.get('/:resource/:id', (req, res) => {
    const row = R.get(req.ax, req.def.name, id(req.params.id));
    return row ? res.json({ data: R.present(req.ax, req.def.name, row) }) : notFound(res);
  });

  api.patch('/:resource/:id', (req, res) => {
    const row = R.update(req.ax, req.def.name, id(req.params.id), req.body);
    return row ? res.json({ data: R.present(req.ax, req.def.name, row) }) : notFound(res);
  });

  api.delete('/:resource/:id', (req, res) => {
    const row = R.remove(req.ax, req.def.name, id(req.params.id));
    return row ? res.status(204).end() : notFound(res);
  });

  api.get('/:resource/:id/audit', (req, res) => {
    const rows = R.auditTrail(req.ax, req.def.name, id(req.params.id));
    return rows ? res.json({ data: rows }) : notFound(res);
  });

  // Errors: validation 400, permission 403; never leak internals.
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err instanceof R.ValidationError) return res.status(400).json({ error: 'Validation failed', details: err.errors });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if (err.status === 403) return res.status(403).json({ error: err.message });
    if (err.status === 413 || err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
    console.error(`[api] ${req.method} ${req.originalUrl} failed:`, err.message);
    res.status(500).json({ error: 'Internal error' });
  });

  return api;
};
