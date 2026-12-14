'use strict';
// Legal entities: owners that are LLCs, corporations, partnerships or trusts.
// The entity page shows what the entity owns (with its share), how those
// properties are doing, the holding company above it and the entities below,
// the 1099 payer it files under, and when its annual report is due. A nightly
// job reminds admins 30 and 7 days before the annual report date and when it
// has passed. Whether and when a report is due depends on the state of
// formation: the date is entered by people, never guessed (needs attorney or
// accountant review).

const { db } = require('../db');

const err = (status, message) => Object.assign(new Error(message), { status });
const today = () => new Date().toISOString().slice(0, 10);
const daysUntil = (d) => Math.round((new Date(`${d}T00:00:00Z`) - new Date(`${today()}T00:00:00Z`)) / 864e5);
const ENTITY_TYPES = ['llc', 'corporation', 'partnership', 'trust'];
const isEntity = (o) => Boolean(o && ENTITY_TYPES.includes(o.entity_type));

const getOwner = (id) => db.prepare('SELECT * FROM owners WHERE id = ?').get(id) || null;

/** Properties the entity owns, with its share and how each is doing. */
function holdings(ownerId, { money = false } = {}) {
  const rows = db.prepare(`SELECT p.id, p.name, p.property_type, p.city, p.state, po.ownership_pct,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id) AS units,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND u.status IN ('occupied', 'notice')) AS occupied,
      (SELECT COALESCE(SUM(l.rent_cents), 0) FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id = p.id AND l.status IN ('active', 'notice')) AS rent_cents
    FROM property_ownerships po JOIN properties p ON p.id = po.property_id WHERE po.owner_id = ? ORDER BY p.name`).all(ownerId);
  if (money) {
    const year = today().slice(0, 4);
    const ytd = db.prepare(`SELECT COALESCE(SUM(CASE WHEN a.type = 'income' THEN jl.credit_cents - jl.debit_cents END), 0)
        - COALESCE(SUM(CASE WHEN a.type = 'expense' THEN jl.debit_cents - jl.credit_cents END), 0) AS noi
      FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN gl_accounts a ON a.id = jl.account_id
      WHERE jl.property_id = ? AND substr(e.entry_date, 1, 4) = ?`);
    for (const r of rows) r.noi_ytd_cents = ytd.get(r.id, year).noi;
  }
  const share = (v, pct) => Math.round((v * pct) / 100);
  const totals = rows.reduce((t, r) => ({
    units: t.units + r.units, occupied: t.occupied + r.occupied, rent_cents: t.rent_cents + r.rent_cents,
    rent_share_cents: t.rent_share_cents + share(r.rent_cents, r.ownership_pct),
    noi_share_cents: money ? t.noi_share_cents + share(r.noi_ytd_cents, r.ownership_pct) : null,
  }), { units: 0, occupied: 0, rent_cents: 0, rent_share_cents: 0, noi_share_cents: money ? 0 : null });
  return { rows, totals };
}

/** The entity page. `sees` = { financials, accounting, tax }. */
function forEntity(ownerId, sees = {}) {
  const o = getOwner(ownerId);
  if (!o) return null;
  const parent = o.parent_owner_id ? getOwner(o.parent_owner_id) : null;
  const children = db.prepare('SELECT id, name, entity_type FROM owners WHERE parent_owner_id = ? ORDER BY name').all(o.id);
  const h = holdings(o.id, { money: Boolean(sees.financials || sees.accounting) });
  let payer = null;
  if (sees.tax && o.tax_payer_id) payer = db.prepare('SELECT id, name, tin_type, tin_last4 FROM tax_payers WHERE id = ?').get(o.tax_payer_id) || null;
  const report = o.annual_report_due_on ? { due: o.annual_report_due_on, days: daysUntil(o.annual_report_due_on) } : null;
  return { owner: o, isEntity: isEntity(o), parent, children, ...h, payer, report };
}

/** Annual report filed: the next one is due a year later. */
function markReportFiled(ownerId) {
  const o = getOwner(ownerId);
  if (!o) throw err(404, 'No such owner.');
  if (!o.annual_report_due_on) throw err(400, 'Set the annual report date first.');
  const d = new Date(`${o.annual_report_due_on}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  const next = d.toISOString().slice(0, 10);
  db.prepare("UPDATE owners SET annual_report_due_on = ?, updated_at = datetime('now') WHERE id = ?").run(next, o.id);
  return next;
}

/** Link the entity to the 1099 payer it files under (or unlink with null). */
function setTaxPayer(ownerId, payerId) {
  const o = getOwner(ownerId);
  if (!o) throw err(404, 'No such owner.');
  if (payerId && !db.prepare('SELECT 1 FROM tax_payers WHERE id = ?').get(payerId)) throw err(400, 'Choose a payer from the list.');
  db.prepare("UPDATE owners SET tax_payer_id = ?, updated_at = datetime('now') WHERE id = ?").run(payerId || null, o.id);
}

/** Stops a holding-company loop (A owns B owns A). */
function checkParent(ownerId, parentId) {
  let cur = parentId;
  for (let i = 0; cur && i < 20; i += 1) {
    if (cur === ownerId) throw err(400, 'An entity cannot own itself, directly or through another entity.');
    cur = getOwner(cur)?.parent_owner_id;
  }
}

/** Nightly: remind admins about annual reports due in 30 or 7 days, or overdue. */
function remindReports() {
  const rows = db.prepare("SELECT id, name, annual_report_due_on, formation_state FROM owners WHERE annual_report_due_on IS NOT NULL AND annual_report_due_on <= date('now', '+30 days')").all();
  if (!rows.length) return '0 due';
  const notify = require('./notify');
  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
  let sent = 0;
  for (const o of rows) {
    const n = daysUntil(o.annual_report_due_on);
    const stage = n < 0 ? 'overdue' : n <= 7 ? '7' : '30';
    for (const uid of admins) {
      notify.notify(uid, {
        kind: 'entity_report', title: n < 0 ? `${o.name}: annual report is overdue` : `${o.name}: annual report due in ${n} day${n === 1 ? '' : 's'}`,
        body: `Due ${o.annual_report_due_on}${o.formation_state ? ` (${o.formation_state})` : ''}. Mark it filed on the entity page once it is done.`,
        link: `/app/owners/${o.id}`, dedupeKey: `entity-report:${o.id}:${o.annual_report_due_on}:${stage}`, email: stage !== '30',
      });
      sent += 1;
    }
  }
  return `${rows.length} due, ${sent} reminders`;
}

module.exports = { ENTITY_TYPES, isEntity, getOwner, holdings, forEntity, markReportFiled, setTaxPayer, checkParent, remindReports };
