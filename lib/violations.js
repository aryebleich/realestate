'use strict';
// HOA and association violations.
//
// A violation is opened against a property (and usually a unit and the lease
// that is the owner's or resident's account), with a cure date. The team sends
// up to three notices, may schedule a hearing, records its outcome, and may
// then post a fine to that lease's ledger (a balanced journal entry through
// accounting.createCharge). Residents on the lease see the shared timeline and
// can respond. Letter wording and fine rules depend on state law and the
// association's documents: the templates here are marked "needs attorney
// review" and fines wait for a notice and an upheld hearing.

const store = require('../db');
const { db } = store;
const R = require('./resources');

const STATUS = {
  open: { label: 'Open', tone: 'warn' },
  notice_sent: { label: 'Notice sent', tone: 'warn' },
  hearing: { label: 'Hearing scheduled', tone: 'info' },
  fined: { label: 'Fined', tone: 'bad' },
  cured: { label: 'Cured', tone: 'good' },
  dismissed: { label: 'Dismissed', tone: 'neutral' },
  closed: { label: 'Closed', tone: 'neutral' },
};
const OPEN = ['open', 'notice_sent', 'hearing', 'fined'];
const NOTICES = {
  1: { name: 'Courtesy notice', short: 'Courtesy' },
  2: { name: 'Notice of violation', short: 'Notice' },
  3: { name: 'Final notice and notice of hearing', short: 'Final' },
};
const EVENT_LABEL = {
  opened: 'Violation opened', note: 'Note', notice: 'Notice sent', hearing_scheduled: 'Hearing scheduled', hearing_held: 'Hearing held',
  fine: 'Fine posted', fine_void: 'Fine voided', cured: 'Cured', not_cured: 'Re-inspected: not cured', dismissed: 'Dismissed',
  reopened: 'Reopened', response: 'Response from the resident', closed: 'Closed',
};
const ATTORNEY_NOTE = 'This letter is a template. Notice periods, hearing rights, fine limits and how a notice must be delivered depend on your state and your association’s governing documents.';

const err = (status, message) => Object.assign(new Error(message), { status });
const bad = (m) => err(400, m);
const today = () => new Date().toISOString().slice(0, 10);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const int = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const shortDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const usd = (c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((c || 0) / 100);

// ------------------------------------------------------------------ access
const MY_LEASES = 'SELECT lr.lease_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE r.user_id = ?';
const owns = (ax, pid) => ax.roles.has('owner') && Boolean(db.prepare(
  'SELECT 1 FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ? AND po.property_id = ?').get(ax.userId, pid));

/** Team members who may change violations at this property. */
const canManage = (ax, pid) => R.manages(ax, pid, 'associations');
/** Staff who may read: admins, or assigned staff whose role gives this section at least "view"; owners read their properties. */
function canStaffView(ax, pid) {
  if (ax.isAdmin) return true;
  if (ax.level('associations') !== 'none' && R.manages(ax, pid)) return true;
  return owns(ax, pid);
}
const isResidentOf = (ax, v) => Boolean(v.lease_id && ax.roles.has('resident')
  && db.prepare(`SELECT 1 FROM leases WHERE id = ? AND id IN (${MY_LEASES})`).get(v.lease_id, ax.userId));
/** 'manage' | 'view' | 'resident' | null */
function accessTo(ax, v) {
  if (!v) return null;
  if (canManage(ax, v.property_id)) return 'manage';
  if (canStaffView(ax, v.property_id)) return 'view';
  if (isResidentOf(ax, v)) return 'resident';
  return null;
}
/** Property ids whose violations this person may see as staff or owner. */
function staffPropertyIds(ax) {
  if (ax.isAdmin) return db.prepare('SELECT id FROM properties').all().map((r) => r.id);
  const ids = new Set();
  if (ax.level('associations') !== 'none' && ax.roles.has('property_manager')) {
    db.prepare('SELECT property_id FROM property_staff WHERE user_id = ?').all(ax.userId).forEach((r) => ids.add(r.property_id));
  }
  if (ax.roles.has('owner')) {
    db.prepare('SELECT po.property_id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE o.user_id = ?').all(ax.userId).forEach((r) => ids.add(r.property_id));
  }
  return [...ids];
}
const canUseRegister = (ax) => ax.isAdmin || (ax.roles.has('property_manager') && ax.level('associations') !== 'none') || staffPropertyIds(ax).length > 0;
const inList = (a) => a.map(() => '?').join(',');

// ------------------------------------------------------------------ rules
function rulesFor(propertyId = null, { all = false } = {}) {
  return db.prepare(`SELECT r.*, p.name AS property_name FROM violation_rules r LEFT JOIN properties p ON p.id = r.property_id
    WHERE (r.property_id IS NULL OR r.property_id = ?)${all ? '' : ' AND r.active = 1'} ORDER BY r.property_id IS NOT NULL, r.code, r.title`).all(propertyId);
}
function allRules(ax) {
  const ids = staffPropertyIds(ax);
  return db.prepare(`SELECT r.*, p.name AS property_name, (SELECT COUNT(*) FROM violations v WHERE v.rule_id = r.id) AS used
    FROM violation_rules r LEFT JOIN properties p ON p.id = r.property_id
    WHERE r.property_id IS NULL${ids.length ? ` OR r.property_id IN (${inList(ids)})` : ''} ORDER BY r.property_id IS NOT NULL, p.name, r.code, r.title`).all(...ids);
}
const getRule = (id) => db.prepare('SELECT * FROM violation_rules WHERE id = ?').get(id) || null;
/** Rules for every property need an admin; a property's own rules need someone who manages it. */
function canEditRule(ax, propertyId) { return propertyId ? canManage(ax, propertyId) : ax.isAdmin; }

function saveRule(ax, input, id = null) {
  const row = id ? getRule(id) : null;
  if (id && !row) throw err(404, 'Rule not found.');
  const propertyId = row ? row.property_id : (int(input.property_id) || null);
  if (!canEditRule(ax, propertyId)) throw err(403, propertyId ? 'You do not manage this property.' : 'Only admins add rules for every property.');
  const title = str(input.title, 120);
  if (!title) throw bad('Rule: enter a title.');
  const cure = input.cure_days === '' || input.cure_days === undefined ? 14 : Number(input.cure_days);
  if (!Number.isInteger(cure) || cure < 0 || cure > 365) throw bad('Days to cure: a whole number from 0 to 365.');
  let fine = null;
  if (String(input.default_fine ?? '').trim() !== '') {
    fine = R.dollarsToCents(input.default_fine);
    if (!Number.isSafeInteger(fine) || fine < 0) throw bad('Default fine: enter an amount in dollars.');
  }
  const vals = [str(input.code, 30), title, str(input.description, 2000), fine, cure];
  if (row) {
    db.prepare("UPDATE violation_rules SET code = ?, title = ?, description = ?, default_fine_cents = ?, cure_days = ?, active = ?, updated_at = datetime('now') WHERE id = ?")
      .run(...vals, input.active === '0' ? 0 : 1, row.id);
    return row.id;
  }
  return db.prepare('INSERT INTO violation_rules (property_id, code, title, description, default_fine_cents, cure_days, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .get(propertyId, ...vals, ax.userId).id;
}

// ------------------------------------------------------------------ violations
function get(id) {
  return db.prepare(`SELECT v.*, p.name AS property_name, p.state AS property_state, p.address_line1, p.city, u.unit_number, r.code AS rule_code, r.title AS rule_title,
      r.description AS rule_description, r.default_fine_cents
    FROM violations v JOIN properties p ON p.id = v.property_id LEFT JOIN units u ON u.id = v.unit_id LEFT JOIN violation_rules r ON r.id = v.rule_id
    WHERE v.id = ?`).get(id) || null;
}
const events = (id, { shared = false } = {}) => db.prepare(`SELECT e.*, u.display_name AS author FROM violation_events e LEFT JOIN users u ON u.id = e.created_by
  WHERE e.violation_id = ?${shared ? ' AND e.shared = 1' : ''} ORDER BY e.id`).all(id);
const addEvent = (vid, ev, userId) => db.prepare(`INSERT INTO violation_events (violation_id, kind, body, notice_level, hearing_at, hearing_place, outcome, amount_cents, charge_id, shared, created_by)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(vid, ev.kind, ev.body || '', ev.notice_level ?? null, ev.hearing_at ?? null, ev.hearing_place ?? null,
  ev.outcome ?? null, ev.amount_cents ?? null, ev.charge_id ?? null, ev.shared === false ? 0 : 1, userId).id;
const setStatus = (vid, status, extra = '') => db.prepare(`UPDATE violations SET status = ?, updated_at = datetime('now')${extra} WHERE id = ?`).run(status, vid);

/** Who the notices go to: residents with accounts on the lease. */
const recipients = (v) => (v.lease_id ? db.prepare(`SELECT DISTINCT r.user_id, r.first_name, r.last_name FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ?`).all(v.lease_id) : []);
const recipientName = (v) => recipients(v).map((r) => `${r.first_name || ''} ${r.last_name || ''}`.trim()).filter(Boolean).join(' and ') || (v.unit_number ? `Owner or resident, unit ${v.unit_number}` : 'Owner or resident');

function tx(fn) {
  db.exec('SAVEPOINT viol');
  try { const out = fn(); db.exec('RELEASE viol'); return out; } catch (e) { db.exec('ROLLBACK TO viol'); db.exec('RELEASE viol'); throw e; }
}

function open(ax, input) {
  const propertyId = int(input.property_id);
  if (!propertyId || !db.prepare('SELECT 1 FROM properties WHERE id = ?').get(propertyId)) throw bad('Property: choose one.');
  if (!canManage(ax, propertyId)) throw err(403, 'You cannot record violations at this property.');
  let unitId = int(input.unit_id) || null;
  if (unitId && !db.prepare('SELECT 1 FROM units WHERE id = ? AND property_id = ?').get(unitId, propertyId)) throw bad('Unit: not at this property.');
  let leaseId = int(input.lease_id) || null;
  if (leaseId) {
    const l = db.prepare('SELECT l.unit_id, u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?').get(leaseId);
    if (!l || l.property_id !== propertyId) throw bad('Account (lease): not at this property.');
    if (unitId && l.unit_id !== unitId) throw bad('Account (lease): not for this unit.');
    unitId = unitId || l.unit_id;
  } else if (unitId) {
    leaseId = db.prepare("SELECT id FROM leases WHERE unit_id = ? AND status IN ('active', 'notice', 'pending_signature') ORDER BY start_date DESC LIMIT 1").get(unitId)?.id || null;
  }
  const rule = int(input.rule_id) ? getRule(int(input.rule_id)) : null;
  if (int(input.rule_id) && (!rule || (rule.property_id && rule.property_id !== propertyId))) throw bad('Rule: not for this property.');
  const title = str(input.title, 160) || (rule ? rule.title : '');
  if (!title) throw bad('Title: describe the violation, or pick a rule.');
  const observed = str(input.observed_on, 10) || today();
  if (!isDate(observed)) throw bad('Observed on: enter a date.');
  let cureBy = str(input.cure_by, 10);
  if (cureBy && !isDate(cureBy)) throw bad('Cure by: enter a date.');
  if (!cureBy) cureBy = addDays(observed, rule ? rule.cure_days : 14);
  if (cureBy < observed) throw bad('Cure by: must be on or after the day it was seen.');
  return tx(() => {
    const id = db.prepare(`INSERT INTO violations (property_id, unit_id, lease_id, rule_id, title, description, location, observed_on, cure_by, reported_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(propertyId, unitId, leaseId, rule ? rule.id : null, title, str(input.description, 4000), str(input.location, 200), observed, cureBy, ax.userId).id;
    addEvent(id, { kind: 'opened', body: `Seen on ${shortDate(observed)}. Cure by ${shortDate(cureBy)}.`, shared: false }, ax.userId);
    return id;
  });
}

function requireManage(ax, v) {
  if (!v) throw err(404, 'Violation not found.');
  if (!canManage(ax, v.property_id)) throw err(403, 'You cannot change violations at this property.');
}
const isOpen = (v) => OPEN.includes(v.status);

/** Sends the next notice (or a chosen level) to the residents on the account, in the app and by email. */
function sendNotice(ax, id, { level, body = '', cure_by = '' } = {}) {
  const v = get(id); requireManage(ax, v);
  if (!isOpen(v)) throw bad('This violation is closed; reopen it to send a notice.');
  const lvl = level ? Number(level) : Math.min(3, v.notice_level + 1);
  if (!NOTICES[lvl]) throw bad('Notice: choose a level.');
  let cure = str(cure_by, 10);
  if (cure && !isDate(cure)) throw bad('Cure by: enter a date.');
  if (cure && cure < today()) throw bad('Cure by: must be today or later.');
  return tx(() => {
    if (cure) db.prepare("UPDATE violations SET cure_by = ?, updated_at = datetime('now') WHERE id = ?").run(cure, id);
    db.prepare(`UPDATE violations SET notice_level = MAX(notice_level, ?), updated_at = datetime('now') WHERE id = ?`).run(lvl, id);
    if (v.status === 'open') setStatus(id, 'notice_sent');
    const eid = addEvent(id, { kind: 'notice', notice_level: lvl, body: str(body, 4000) }, ax.userId);
    const to = recipients(v);
    const notify = require('./notify');
    for (const r of to) {
      if (!r.user_id) continue;
      notify.notify(r.user_id, {
        kind: 'violation_notice', title: `${NOTICES[lvl].name}: ${v.title}`.slice(0, 200),
        body: `${v.property_name}${v.unit_number ? `, unit ${v.unit_number}` : ''}. Please correct this by ${cure || v.cure_by || 'the date in the notice'}.`,
        link: `/app/violations/${id}`, dedupeKey: `violation-notice-${eid}`, email: true,
      });
    }
    return { eventId: eid, delivered: to.filter((r) => r.user_id).length };
  });
}

function scheduleHearing(ax, id, { hearing_at, place = '', body = '' }) {
  const v = get(id); requireManage(ax, v);
  if (!isOpen(v)) throw bad('This violation is closed; reopen it first.');
  if (!v.notice_level) throw bad('Send a notice before scheduling a hearing.');
  const at = str(hearing_at, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at) || Number.isNaN(Date.parse(at))) throw bad('Hearing: enter a date and time.');
  return tx(() => {
    setStatus(id, 'hearing');
    const eid = addEvent(id, { kind: 'hearing_scheduled', hearing_at: at, hearing_place: str(place, 200), body: str(body, 4000) }, ax.userId);
    const notify = require('./notify');
    for (const r of recipients(v)) {
      if (r.user_id) notify.notify(r.user_id, { kind: 'violation_hearing', title: `Hearing scheduled: ${v.title}`.slice(0, 200), body: `${at.replace('T', ' at ')}${place ? `, ${str(place, 200)}` : ''}. You may attend and be heard.`, link: `/app/violations/${id}`, dedupeKey: `violation-hearing-${eid}`, email: true });
    }
    return eid;
  });
}

function recordHearing(ax, id, { outcome, body = '' }) {
  const v = get(id); requireManage(ax, v);
  if (!['upheld', 'dismissed', 'continued'].includes(outcome)) throw bad('Hearing outcome: choose upheld, dismissed or continued.');
  if (!events(id).some((e) => e.kind === 'hearing_scheduled')) throw bad('Schedule the hearing first.');
  return tx(() => {
    addEvent(id, { kind: 'hearing_held', outcome, body: str(body, 4000) }, ax.userId);
    if (outcome === 'dismissed') setStatus(id, 'dismissed', ", closed_at = datetime('now')");
    else if (outcome === 'upheld' && v.status === 'hearing') setStatus(id, 'notice_sent');
  });
}

/** Whether a fine may be posted now, and why not. */
function fineCheck(v, evs = events(v.id)) {
  if (!isOpen(v)) return 'This violation is closed.';
  if (!v.lease_id) return 'Link the violation to an account (lease) so the fine can go on its ledger.';
  if (!evs.some((e) => e.kind === 'notice')) return 'Send a notice first.';
  if (!evs.some((e) => e.kind === 'hearing_held' && e.outcome === 'upheld')) return 'Hold a hearing first; fines follow an upheld hearing (needs attorney review for your state).';
  return null;
}

function fine(ax, id, { amount, due_date = '', body = '' }) {
  const v = get(id); requireManage(ax, v);
  const why = fineCheck(v);
  if (why) throw bad(why);
  const cents = R.dollarsToCents(amount);
  if (!Number.isSafeInteger(cents) || cents <= 0) throw bad('Fine: enter an amount in dollars.');
  const due = str(due_date, 10) || today();
  if (!isDate(due)) throw bad('Due date: enter a date.');
  const accounting = require('./accounting');
  return tx(() => {
    const chargeId = accounting.createCharge({ lease_id: v.lease_id, kind: 'fee', amount_cents: cents, due_date: due, description: `Violation fine: ${v.title}`.slice(0, 200), category: 'violation_fine' }, ax.userId);
    db.prepare("UPDATE violations SET fines_cents = fines_cents + ?, status = 'fined', updated_at = datetime('now') WHERE id = ?").run(cents, id);
    const eid = addEvent(id, { kind: 'fine', amount_cents: cents, charge_id: chargeId, body: str(body, 4000) }, ax.userId);
    const notify = require('./notify');
    for (const r of recipients(v)) {
      if (r.user_id) notify.notify(r.user_id, { kind: 'violation_fine', title: `Fine of ${usd(cents)}: ${v.title}`.slice(0, 200), body: `Due ${due}. It is on your account ledger.`, link: `/app/violations/${id}`, dedupeKey: `violation-fine-${eid}`, email: true });
    }
    return { eventId: eid, chargeId };
  });
}

function voidFine(ax, id, eventId, { body = '' } = {}) {
  const v = get(id); requireManage(ax, v);
  const e = db.prepare("SELECT * FROM violation_events WHERE id = ? AND violation_id = ? AND kind = 'fine'").get(eventId, id);
  if (!e) throw err(404, 'Fine not found.');
  if (db.prepare("SELECT 1 FROM violation_events WHERE violation_id = ? AND kind = 'fine_void' AND charge_id = ?").get(id, e.charge_id)) throw bad('This fine is already voided.');
  const accounting = require('./accounting');
  return tx(() => {
    if (e.charge_id) accounting.voidCharge(e.charge_id, ax.userId);
    db.prepare("UPDATE violations SET fines_cents = MAX(0, fines_cents - ?), updated_at = datetime('now') WHERE id = ?").run(e.amount_cents, id);
    const left = db.prepare('SELECT fines_cents FROM violations WHERE id = ?').get(id).fines_cents;
    if (!left && v.status === 'fined') setStatus(id, 'notice_sent');
    return addEvent(id, { kind: 'fine_void', amount_cents: e.amount_cents, charge_id: e.charge_id, body: str(body, 4000) || 'Fine voided; the charge is reversed on the ledger.' }, ax.userId);
  });
}

/** Re-inspection result, dismissal, closing, reopening and notes. */
function act(ax, id, action, { body = '', shared = true, cure_by = '' } = {}) {
  const v = get(id); requireManage(ax, v);
  const text = str(body, 4000);
  return tx(() => {
    switch (action) {
      case 'cured':
        if (!isOpen(v)) throw bad('Already closed.');
        setStatus(id, 'cured', ", closed_at = datetime('now')");
        return addEvent(id, { kind: 'cured', body: text || 'Re-inspected: corrected.' }, ax.userId);
      case 'not_cured': {
        if (!isOpen(v)) throw bad('This violation is closed.');
        let cure = str(cure_by, 10);
        if (cure && (!isDate(cure) || cure < today())) throw bad('New cure date: enter today or a later date.');
        if (cure) db.prepare("UPDATE violations SET cure_by = ?, updated_at = datetime('now') WHERE id = ?").run(cure, id);
        return addEvent(id, { kind: 'not_cured', body: text || `Re-inspected: not corrected.${cure ? ` New cure date ${cure}.` : ''}` }, ax.userId);
      }
      case 'dismiss':
        if (!isOpen(v)) throw bad('Already closed.');
        setStatus(id, 'dismissed', ", closed_at = datetime('now')");
        return addEvent(id, { kind: 'dismissed', body: text }, ax.userId);
      case 'close':
        if (!isOpen(v)) throw bad('Already closed.');
        setStatus(id, 'closed', ", closed_at = datetime('now')");
        return addEvent(id, { kind: 'closed', body: text }, ax.userId);
      case 'reopen':
        if (isOpen(v)) throw bad('Already open.');
        setStatus(id, v.fines_cents ? 'fined' : v.notice_level ? 'notice_sent' : 'open', ', closed_at = NULL');
        return addEvent(id, { kind: 'reopened', body: text }, ax.userId);
      case 'note':
        if (!text) throw bad('Note: write something.');
        return addEvent(id, { kind: 'note', body: text, shared: shared !== false }, ax.userId);
      default:
        throw err(404, 'Unknown action.');
    }
  });
}

/** A resident on the account answers (photos go through the attachments upload). */
function respond(ax, id, body) {
  const v = get(id);
  if (!v || accessTo(ax, v) !== 'resident') throw err(404, 'Violation not found.');
  const text = str(body, 4000);
  if (!text) throw bad('Response: write something.');
  const eid = addEvent(id, { kind: 'response', body: text }, ax.userId);
  const notify = require('./notify');
  for (const s of db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(v.property_id)) {
    notify.notify(s.user_id, { kind: 'violation_response', title: `Response on violation: ${v.title}`.slice(0, 200), body: text.slice(0, 300), link: `/app/violations/${id}#timeline`, dedupeKey: `violation-response-${eid}` });
  }
  return eid;
}

// ------------------------------------------------------------------ lists
const overdue = (v, on = today()) => isOpen(v) && v.cure_by && v.cure_by < on && v.status !== 'fined';

function register(ax, { status = 'open', property_id = null, q = '', page = 1, on = today() } = {}) {
  const ids = staffPropertyIds(ax);
  const where = [ids.length ? `v.property_id IN (${inList(ids)})` : '0'];
  const params = [...ids];
  if (property_id && ids.includes(Number(property_id))) { where.push('v.property_id = ?'); params.push(Number(property_id)); }
  if (status === 'open') where.push(`v.status IN (${inList(OPEN)})`), params.push(...OPEN);
  else if (status === 'overdue') { where.push(`v.status IN ('open', 'notice_sent', 'hearing') AND v.cure_by < ?`); params.push(on); }
  else if (status === 'hearing') where.push("v.status = 'hearing'");
  else if (status === 'closed') where.push("v.status IN ('cured', 'dismissed', 'closed')");
  const term = str(q, 80);
  if (term) { where.push('(v.title LIKE ? OR v.description LIKE ? OR u.unit_number LIKE ? OR p.name LIKE ?)'); params.push(...Array(4).fill(`%${term}%`)); }
  const sql = `FROM violations v JOIN properties p ON p.id = v.property_id LEFT JOIN units u ON u.id = v.unit_id LEFT JOIN violation_rules r ON r.id = v.rule_id WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...params).n;
  const per = 50;
  const pg = Math.max(1, Math.min(Number(page) || 1, Math.max(1, Math.ceil(total / per))));
  const rows = db.prepare(`SELECT v.*, p.name AS property_name, u.unit_number, r.code AS rule_code ${sql}
    ORDER BY CASE WHEN v.status IN ('open', 'notice_sent', 'hearing') AND v.cure_by < ? THEN 0 ELSE 1 END, v.cure_by IS NULL, v.cure_by, v.id DESC LIMIT ? OFFSET ?`)
    .all(...params, on, per, (pg - 1) * per).map((v) => ({ ...v, overdue: overdue(v, on) }));
  const cnt = (cond, ...p) => (ids.length ? db.prepare(`SELECT COUNT(*) AS n FROM violations v WHERE v.property_id IN (${inList(ids)}) AND ${cond}`).get(...ids, ...p).n : 0);
  const counts = {
    open: cnt(`v.status IN (${inList(OPEN)})`, ...OPEN),
    overdue: cnt("v.status IN ('open', 'notice_sent', 'hearing') AND v.cure_by < ?", on),
    hearing: cnt("v.status = 'hearing'"),
    fines_cents: ids.length ? db.prepare(`SELECT COALESCE(SUM(fines_cents), 0) AS s FROM violations WHERE property_id IN (${inList(ids)}) AND status = 'fined'`).get(...ids).s : 0,
  };
  const properties = ids.length ? db.prepare(`SELECT id, name FROM properties WHERE id IN (${inList(ids)}) ORDER BY name`).all(...ids) : [];
  return { rows, total, page: pg, pages: Math.max(1, Math.ceil(total / per)), counts, properties };
}

/** A resident's violations (their leases), for the portal. */
const forResident = (userId) => db.prepare(`SELECT v.*, p.name AS property_name, u.unit_number FROM violations v JOIN properties p ON p.id = v.property_id
  LEFT JOIN units u ON u.id = v.unit_id WHERE v.lease_id IN (${MY_LEASES}) ORDER BY v.status IN ('cured', 'dismissed', 'closed'), v.id DESC LIMIT 20`).all(userId);

/** Count for the dashboard's needs-attention list. */
function overdueCount(propertyIds, on = today()) {
  if (!propertyIds.length) return 0;
  return db.prepare(`SELECT COUNT(*) AS n FROM violations WHERE property_id IN (${inList(propertyIds)}) AND status IN ('open', 'notice_sent', 'hearing') AND cure_by < ?`).get(...propertyIds, on).n;
}

/** Daily: tell the property team once when a cure date passes and once on a hearing day. */
function remind({ on = today() } = {}) {
  const notify = require('./notify');
  let sent = 0;
  const staffOf = (pid) => db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(pid).map((r) => r.user_id);
  const late = db.prepare("SELECT v.*, p.name AS property_name FROM violations v JOIN properties p ON p.id = v.property_id WHERE v.status IN ('open', 'notice_sent', 'hearing') AND v.cure_by < ?").all(on);
  for (const v of late) {
    for (const uid of staffOf(v.property_id)) {
      if (notify.notify(uid, { kind: 'violation_overdue', title: `Cure date passed: ${v.title}`.slice(0, 200), body: `${v.property_name}. Cure by was ${v.cure_by}. Re-inspect, send the next notice or close it.`, link: `/app/violations/${v.id}`, dedupeKey: `violation-overdue-${v.id}-${v.cure_by}` })) sent += 1;
    }
  }
  const hearings = db.prepare(`SELECT e.*, v.property_id, v.title FROM violation_events e JOIN violations v ON v.id = e.violation_id
    WHERE e.kind = 'hearing_scheduled' AND substr(e.hearing_at, 1, 10) = ? AND v.status = 'hearing'`).all(on);
  for (const h of hearings) {
    for (const uid of staffOf(h.property_id)) {
      if (notify.notify(uid, { kind: 'violation_hearing', title: `Hearing today: ${h.title}`.slice(0, 200), body: `${h.hearing_at.slice(11)}${h.hearing_place ? `, ${h.hearing_place}` : ''}. Record the outcome afterwards.`, link: `/app/violations/${h.violation_id}`, dedupeKey: `violation-hearing-day-${h.id}` })) sent += 1;
    }
  }
  return { overdue: late.length, notified: sent };
}

/** The text of a notice letter. Plain sentences; the page marks it for attorney review. */
function letter(v, e) {
  const lvl = e.notice_level || 1;
  const long = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
  const cure = v.cure_by ? long(v.cure_by) : 'the date stated by the association';
  const seen = long(v.observed_on);
  const rule = v.rule_title ? `${v.rule_code ? `${v.rule_code}: ` : ''}${v.rule_title}` : null;
  const paras = [];
  if (lvl === 1) paras.push(`This is a friendly reminder. On ${seen}, we noticed the following at your home${v.location ? ` (${v.location})` : ''}: ${v.title}.`);
  else paras.push(`This notice is about a violation of the association’s rules observed on ${seen}${v.location ? ` at ${v.location}` : ''}: ${v.title}.`);
  if (v.description) paras.push(v.description);
  if (rule) paras.push(`Rule: ${rule}.${v.rule_description ? ` ${v.rule_description}` : ''}`);
  paras.push(`Please correct this by ${cure}.`);
  if (lvl >= 2) paras.push('If it is not corrected, the association may take further action under its governing documents, which may include a hearing and a fine.');
  if (lvl === 3) paras.push('You have the right to a hearing before the board (or its committee) before any fine is imposed, and to be heard in person or in writing. The date, time and place will be sent to you separately if a hearing is scheduled.');
  if (e.body) paras.push(e.body);
  paras.push('If you have already corrected this, or believe this notice is in error, please reply through your resident portal or contact the management office.');
  return { title: NOTICES[lvl].name, paras };
}

module.exports = {
  STATUS, OPEN, NOTICES, EVENT_LABEL, ATTORNEY_NOTE,
  canManage, canStaffView, accessTo, staffPropertyIds, canUseRegister, canEditRule,
  rulesFor, allRules, getRule, saveRule, get, events, recipients, recipientName,
  open, sendNotice, scheduleHearing, recordHearing, fineCheck, fine, voidFine, act, respond,
  register, forResident, overdueCount, remind, letter, overdue, isOpen, usd, today,
};
