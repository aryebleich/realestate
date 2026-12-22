'use strict';
// Response and completion targets for repair requests (SLAs).
// - Targets by priority: the portfolio's, or a property's own where set.
// - A work order is "answered" the first time it moves past "new" (assigned,
//   in progress, on hold, completed) or gets a contractor. It is "finished"
//   when completed. Cancelled jobs have no targets.
// - Due times are fixed when the job is opened and worked out again if its
//   priority changes. The clock runs in plain hours, nights and weekends
//   included, and does not stop while a job is on hold.
// - Every 5 minutes, jobs that just went past a target notify admins and the
//   property's assigned staff, once per job and target.
// Times are stored in UTC ("YYYY-MM-DD HH:MM:SS"); pages show how long until
// or since a due time, so nothing depends on where the server is.

const { db } = require('../db');

const PRIORITIES = ['emergency', 'high', 'normal', 'low'];
const LABEL = { emergency: 'Emergency', high: 'High', normal: 'Normal', low: 'Low' };
const SOON = 0.25; // "due soon" when less than a quarter of the time is left
const DAY = 86400000;
const clock = { now: () => Date.now() };

const ms = (t) => (t ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${String(t).replace(' ', 'T')}Z`) : NaN);
const sqlTime = (n) => new Date(n).toISOString().slice(0, 19).replace('T', ' ');

/** The targets that apply at a property: { priority: { respond_hours, finish_hours, own } }. */
function targetsFor(propertyId) {
  const rows = db.prepare('SELECT * FROM maintenance_sla_targets WHERE property_id IS NULL OR property_id = ?').all(propertyId || 0);
  const out = {};
  for (const p of PRIORITIES) {
    const own = rows.find((r) => r.property_id && r.priority === p);
    const base = rows.find((r) => !r.property_id && r.priority === p);
    const t = own || base;
    out[p] = t ? { respond_hours: t.respond_hours, finish_hours: t.finish_hours, own: Boolean(own) } : null;
  }
  return out;
}

/** Due times for a job opened at `openedAt` (ms) with this priority. */
function dueTimes(propertyId, priority, openedAt) {
  const t = targetsFor(propertyId)[priority || 'normal'];
  if (!t) return { respond_due_at: null, finish_due_at: null };
  return { respond_due_at: sqlTime(openedAt + t.respond_hours * 3600000), finish_due_at: sqlTime(openedAt + t.finish_hours * 3600000) };
}

/**
 * Called from the work order's beforeWrite: stamps due times on a new job or
 * a priority change, and the first answer. `data` is what is being written.
 */
function stamp(data, row) {
  const now = clock.now();
  const priority = data.priority || (row && row.priority) || 'normal';
  if (!row) data.created_at = sqlTime(now); // the same clock as the due times
  if (!row || (data.priority && data.priority !== row.priority)) {
    Object.assign(data, dueTimes(row ? row.property_id : data.property_id, priority, row ? ms(row.created_at) || now : now));
  }
  const status = data.status || (row && row.status) || 'new';
  if ((!row || !row.responded_at) && ((status !== 'new' && status !== 'cancelled') || (data.vendor_id && (!row || !row.vendor_id)))) data.responded_at = sqlTime(now);
}

/** Due times worked out for one job made outside the usual form (scheduled upkeep, inspections). */
function restamp(woId) {
  const wo = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(woId);
  if (!wo) return;
  const d = dueTimes(wo.property_id, wo.priority, ms(wo.created_at) || clock.now());
  db.prepare(`UPDATE work_orders SET respond_due_at = ?, finish_due_at = ?,
    responded_at = COALESCE(responded_at, CASE WHEN status NOT IN ('new', 'cancelled') OR vendor_id IS NOT NULL THEN ? END) WHERE id = ?`).run(d.respond_due_at, d.finish_due_at, sqlTime(clock.now()), wo.id);
}

function part(due, done, openedAt, now, closed) {
  const d = ms(due);
  if (Number.isNaN(d)) return { status: 'none' };
  const at = ms(done);
  if (!Number.isNaN(at)) return { status: at <= d ? 'met' : 'late', due: d, at, by: at - d };
  if (closed) return { status: 'none' };
  if (now > d) return { status: 'overdue', due: d, by: now - d };
  const left = d - now;
  const span = d - (openedAt || now);
  return { status: span > 0 && left / span < SOON ? 'soon' : 'open', due: d, left };
}

/** Where a job stands against its targets. */
function state(wo, now = clock.now()) {
  const opened = ms(wo.created_at);
  const cancelled = wo.status === 'cancelled';
  const respond = part(wo.respond_due_at, wo.responded_at, opened, now, cancelled || wo.status === 'completed');
  const finish = part(wo.finish_due_at, wo.status === 'completed' ? wo.completed_at : null, opened, now, cancelled);
  const rank = { overdue: 4, late: 3, soon: 2, open: 1, met: 0, none: -1 };
  const worst = [respond, finish].sort((a, b) => rank[b.status] - rank[a.status])[0].status;
  return { respond, finish, worst };
}

/** "3 h", "2 d 4 h", "25 min". */
function span(n) {
  const m = Math.max(0, Math.round(Math.abs(n) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}
/** Words for one part: "due in 3 h", "5 h late", "on time". */
function words(p) {
  return ({ overdue: `${span(p.by)} overdue`, late: `${span(p.by)} late`, met: 'on time', soon: `due in ${span(p.left)}`, open: `due in ${span(p.left)}`, none: '' })[p.status];
}

const placeholders = (ids) => ids.map(() => '?').join(',');

/** Open jobs at these properties with their state, most urgent first. */
function openJobs(propertyIds, now = clock.now()) {
  if (!propertyIds.length) return [];
  return db.prepare(`SELECT w.*, p.name AS property_name, u.unit_number, v.company_name AS vendor_name FROM work_orders w
      JOIN properties p ON p.id = w.property_id LEFT JOIN units u ON u.id = w.unit_id LEFT JOIN vendors v ON v.id = w.vendor_id
      WHERE w.property_id IN (${placeholders(propertyIds)}) AND w.status NOT IN ('completed', 'cancelled')`).all(...propertyIds)
    .map((w) => ({ ...w, sla: state(w, now) }))
    .sort((a, b) => {
      const next = (x) => Math.min(...[x.sla.respond, x.sla.finish].filter((p) => ['overdue', 'soon', 'open'].includes(p.status)).map((p) => p.due), Infinity);
      return next(a) - next(b) || a.id - b.id;
    });
}

const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

/** How the last `days` went: by priority and by contractor, for jobs opened in that window. */
function performance(propertyIds, { days = 90, now = clock.now() } = {}) {
  const empty = { byPriority: [], byVendor: [], total: null };
  if (!propertyIds.length) return empty;
  const since = sqlTime(now - days * DAY);
  const jobs = db.prepare(`SELECT w.*, v.company_name AS vendor_name FROM work_orders w LEFT JOIN vendors v ON v.id = w.vendor_id
    WHERE w.property_id IN (${placeholders(propertyIds)}) AND w.created_at >= ? AND w.status != 'cancelled'`).all(...propertyIds, since)
    .map((w) => ({ ...w, sla: state(w, now) }));
  const sum = (list) => {
    const answered = list.filter((w) => ['met', 'late'].includes(w.sla.respond.status) || (w.sla.respond.status === 'overdue'));
    const respondedOnTime = list.filter((w) => w.sla.respond.status === 'met').length;
    const finishedDue = list.filter((w) => ['met', 'late', 'overdue'].includes(w.sla.finish.status));
    const finishedOnTime = list.filter((w) => w.sla.finish.status === 'met').length;
    const rHours = list.filter((w) => w.responded_at).map((w) => (ms(w.responded_at) - ms(w.created_at)) / 3600000).filter((h) => h >= 0);
    const fHours = list.filter((w) => w.status === 'completed' && w.completed_at).map((w) => (ms(w.completed_at) - ms(w.created_at)) / 3600000).filter((h) => h >= 0);
    return {
      jobs: list.length, respond_pct: pct(respondedOnTime, answered.length), finish_pct: pct(finishedOnTime, finishedDue.length),
      respond_median_h: median(rHours), finish_median_h: median(fHours), overdue: list.filter((w) => w.sla.worst === 'overdue').length,
    };
  };
  const byPriority = PRIORITIES.map((p) => ({ priority: p, ...sum(jobs.filter((w) => w.priority === p)) })).filter((r) => r.jobs);
  const vendors = new Map();
  for (const w of jobs.filter((x) => x.vendor_id)) { if (!vendors.has(w.vendor_id)) vendors.set(w.vendor_id, []); vendors.get(w.vendor_id).push(w); }
  const byVendor = [...vendors.values()].map((list) => ({ vendor_id: list[0].vendor_id, vendor_name: list[0].vendor_name, ...sum(list) }))
    .sort((a, b) => (a.finish_pct ?? 101) - (b.finish_pct ?? 101) || b.jobs - a.jobs);
  return { byPriority, byVendor, total: sum(jobs), days };
}

/** Saves targets for the portfolio (propertyId null) or a property. Hours must be whole numbers, answer before finish. */
function saveTargets(propertyId, rows, userId) {
  const errs = [];
  const clean = [];
  for (const p of PRIORITIES) {
    const r = rows[p] || {};
    const empty = (v) => v === undefined || v === null || v === '';
    if (propertyId && empty(r.respond_hours) && empty(r.finish_hours)) { clean.push([p, null]); continue; }
    const a = Number(r.respond_hours); const b = Number(r.finish_hours);
    if (!Number.isInteger(a) || a < 1 || a > 2160) errs.push(`${LABEL[p]}: answer within 1 to 2160 hours.`);
    else if (!Number.isInteger(b) || b < 1 || b > 8760) errs.push(`${LABEL[p]}: finish within 1 to 8760 hours.`);
    else if (b < a) errs.push(`${LABEL[p]}: the finish time cannot be shorter than the answer time.`);
    else clean.push([p, { a, b }]);
  }
  if (errs.length) throw Object.assign(new Error(errs.join(' ')), { status: 400 });
  const del = db.prepare('DELETE FROM maintenance_sla_targets WHERE IFNULL(property_id, 0) = ? AND priority = ?');
  const ins = db.prepare('INSERT INTO maintenance_sla_targets (property_id, priority, respond_hours, finish_hours, updated_by) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const [p, v] of clean) {
      del.run(propertyId || 0, p);
      if (v) ins.run(propertyId || null, p, v.a, v.b, userId || null);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function clearTargets(propertyId) { db.prepare('DELETE FROM maintenance_sla_targets WHERE property_id = ?').run(propertyId); }

/** Properties (of these) with their own targets. */
function overrides(propertyIds) {
  if (!propertyIds.length) return [];
  return db.prepare(`SELECT DISTINCT p.id, p.name FROM maintenance_sla_targets t JOIN properties p ON p.id = t.property_id WHERE t.property_id IN (${placeholders(propertyIds)}) ORDER BY p.name`).all(...propertyIds);
}

function staffFor(propertyId) {
  const ids = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
  ids.push(...db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(propertyId).map((r) => r.user_id));
  return [...new Set(ids)];
}

/** Every 5 minutes: tell staff about jobs that just went past a target (once per job and target). */
function alerts({ now = clock.now() } = {}) {
  const t = sqlTime(now);
  const late = db.prepare(`SELECT w.*, p.name AS property_name FROM work_orders w JOIN properties p ON p.id = w.property_id
    WHERE w.status NOT IN ('completed', 'cancelled') AND ((w.responded_at IS NULL AND w.respond_due_at < ?) OR w.finish_due_at < ?)`).all(t, t);
  const { notify } = require('./notify');
  let sent = 0;
  for (const w of late) {
    const s = state(w, now);
    for (const [kind, p, what] of [['respond', s.respond, 'answered'], ['finish', s.finish, 'finished']]) {
      if (p.status !== 'overdue') continue;
      for (const uid of staffFor(w.property_id)) {
        if (notify(uid, { kind: 'sla', title: `${LABEL[w.priority]} repair not ${what} in time: ${w.title}`.slice(0, 200), body: `${w.property_name}: the target was to have it ${what} ${span(p.by)} ago.`, link: `/app/work_orders/${w.id}`, dedupeKey: `sla:${kind}:${w.id}:${w.respond_due_at}:${w.finish_due_at}`, email: w.priority === 'emergency' })) sent++;
      }
    }
  }
  return { late: late.length, sent };
}

module.exports = { PRIORITIES, LABEL, clock, ms, sqlTime, targetsFor, dueTimes, stamp, restamp, state, span, words, openJobs, performance, saveTargets, clearTargets, overrides, alerts };
