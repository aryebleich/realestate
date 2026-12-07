'use strict';
// Insights: data-quality flags, billing anomalies, delinquency and renewal
// (churn) risk, and compliance checks. Each score is a transparent sum of
// named factors so staff can see why, and every item is a prompt for a person
// to look, never an automatic action against a resident. Scores must not be
// used to screen applicants.

const crypto = require('node:crypto');
const { db } = require('../db');
const { medianOf } = require('./maintenance');

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fp = (...parts) => crypto.createHash('sha1').update(parts.join('|')).digest('hex');

function upsert(found, item) {
  const f = fp(item.kind, item.entity_type, item.entity_id, item.key || '');
  found.add(f);
  db.prepare(`INSERT INTO insights (kind, severity, property_id, entity_type, entity_id, title, detail, score, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (fingerprint) DO UPDATE SET severity = excluded.severity, title = excluded.title, detail = excluded.detail, score = excluded.score,
      last_seen_at = datetime('now'), status = CASE WHEN insights.status = 'resolved' THEN 'open' ELSE insights.status END`)
    .run(item.kind, item.severity || 'info', item.property_id ?? null, item.entity_type ?? null, item.entity_id ?? null, item.title, item.detail || '', item.score ?? null, f);
}

// ----- data quality -----
function dataQuality(add) {
  for (const r of db.prepare(`SELECT l.id, u.property_id, u.unit_number FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.status IN ('active', 'notice')
      AND NOT EXISTS (SELECT 1 FROM lease_residents lr WHERE lr.lease_id = l.id)`).all()) {
    add({ kind: 'data_quality', severity: 'warn', property_id: r.property_id, entity_type: 'lease', entity_id: r.id, title: `Active lease #${r.id} (unit ${r.unit_number}) has no residents`, detail: 'Add the residents so they get the portal, reminders and statements.' });
  }
  for (const r of db.prepare(`SELECT u.id, u.property_id, u.unit_number, u.status FROM units u WHERE u.status = 'occupied'
      AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.unit_id = u.id AND l.status IN ('active', 'notice'))`).all()) {
    add({ kind: 'data_quality', severity: 'warn', property_id: r.property_id, entity_type: 'unit', entity_id: r.id, title: `Unit ${r.unit_number} is marked occupied but has no active lease`, detail: 'Either the lease is missing or the unit status is out of date.' });
  }
  for (const r of db.prepare(`SELECT u.id, u.property_id, u.unit_number FROM units u WHERE u.status = 'vacant'
      AND EXISTS (SELECT 1 FROM leases l WHERE l.unit_id = u.id AND l.status = 'active' AND l.start_date <= date('now'))`).all()) {
    add({ kind: 'data_quality', severity: 'warn', property_id: r.property_id, entity_type: 'unit', entity_id: r.id, title: `Unit ${r.unit_number} is marked vacant but has an active lease`, detail: 'Vacancy reports and pricing are wrong until this is fixed.' });
  }
  for (const r of db.prepare(`SELECT l.id, u.property_id, u.unit_number FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.status = 'active' AND l.end_date IS NOT NULL AND l.end_date < date('now')`).all()) {
    add({ kind: 'data_quality', severity: 'info', property_id: r.property_id, entity_type: 'lease', entity_id: r.id, title: `Lease #${r.id} (unit ${r.unit_number}) is past its end date but still active`, detail: 'Mark it month-to-month (clear the end date), renew it or end it.' });
  }
  for (const r of db.prepare(`SELECT p.id, p.name FROM properties p WHERE NOT EXISTS (SELECT 1 FROM property_ownerships po WHERE po.property_id = p.id)`).all()) {
    add({ kind: 'data_quality', severity: 'info', property_id: r.id, entity_type: 'property', entity_id: r.id, title: `${r.name} has no owner recorded`, detail: 'Owner statements and distributions need an owner.' });
  }
  for (const r of db.prepare(`SELECT p.id, p.name, SUM(po.ownership_pct) AS pct FROM properties p JOIN property_ownerships po ON po.property_id = p.id GROUP BY p.id HAVING ABS(SUM(po.ownership_pct) - 100) > 0.01`).all()) {
    add({ kind: 'data_quality', severity: 'warn', property_id: r.id, entity_type: 'property', entity_id: r.id, title: `${r.name}: ownership adds up to ${r.pct}%`, detail: 'Owner statements split by these shares; they should total 100%.' });
  }
  for (const r of db.prepare(`SELECT r.id, r.first_name, r.last_name FROM residents r WHERE r.email = '' AND EXISTS (SELECT 1 FROM lease_residents lr JOIN leases l ON l.id = lr.lease_id WHERE lr.resident_id = r.id AND l.status IN ('active', 'notice'))`).all()) {
    add({ kind: 'data_quality', severity: 'info', entity_type: 'resident', entity_id: r.id, title: `${r.first_name} ${r.last_name} has no email`, detail: 'They cannot sign in to the portal or receive reminders.' });
  }
  for (const r of db.prepare(`SELECT w.id, w.property_id, v.company_name, v.coi_expires_on FROM work_orders w JOIN vendors v ON v.id = w.vendor_id
      WHERE w.status NOT IN ('completed', 'cancelled') AND v.coi_expires_on IS NOT NULL AND v.coi_expires_on < date('now')`).all()) {
    add({ kind: 'compliance', severity: 'high', property_id: r.property_id, entity_type: 'work_order', entity_id: r.id, title: `${r.company_name} is on an open job with insurance that expired ${r.coi_expires_on}`, detail: 'Get a current certificate of insurance before work continues.' });
  }
}

// ----- billing anomalies -----
function billing(add) {
  const bills = db.prepare("SELECT b.*, v.company_name FROM bills b LEFT JOIN vendors v ON v.id = b.vendor_id WHERE b.status != 'void' AND b.bill_date >= date('now', '-730 days')").all();
  const byAcct = new Map();
  for (const b of bills) {
    const k = `${b.property_id}:${b.account_id}`;
    if (!byAcct.has(k)) byAcct.set(k, []);
    byAcct.get(k).push(b.amount_cents);
  }
  for (const b of bills.filter((x) => x.bill_date >= new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10))) {
    const others = byAcct.get(`${b.property_id}:${b.account_id}`).filter((a) => a !== b.amount_cents);
    if (others.length >= 4) {
      const med = medianOf(others);
      if (b.amount_cents > med * 2.5) {
        add({ kind: 'billing_anomaly', severity: 'warn', property_id: b.property_id, entity_type: 'bill', entity_id: b.id, score: Math.round((b.amount_cents / med) * 10) / 10,
          title: `Bill #${b.id} is ${Math.round((b.amount_cents / med) * 10) / 10}× the usual amount for this account`, detail: `${usd.format(b.amount_cents / 100)} vs a median of ${usd.format(med / 100)} across ${others.length} other bills.` });
      }
    }
  }
  for (const r of db.prepare(`SELECT vendor_id, invoice_number, GROUP_CONCAT(id) AS ids, MIN(property_id) AS property_id FROM bills WHERE status != 'void' AND invoice_number != '' AND vendor_id IS NOT NULL
      GROUP BY vendor_id, lower(invoice_number) HAVING COUNT(*) > 1`).all()) {
    const first = Number(r.ids.split(',')[0]);
    add({ kind: 'billing_anomaly', severity: 'high', property_id: r.property_id, entity_type: 'bill', entity_id: first, key: r.invoice_number,
      title: `Invoice ${r.invoice_number} was entered more than once (bills ${r.ids.split(',').map((x) => `#${x}`).join(', ')})`, detail: 'Possible duplicate payment. Void the extra bill if it is the same invoice.' });
  }
  for (const r of db.prepare(`SELECT a.id, a.property_id, a.amount_cents, b.id AS other FROM bills a JOIN bills b ON b.vendor_id = a.vendor_id AND b.amount_cents = a.amount_cents AND b.id > a.id
      AND abs(julianday(b.bill_date) - julianday(a.bill_date)) <= 7 WHERE a.status != 'void' AND b.status != 'void' AND a.vendor_id IS NOT NULL AND a.bill_date >= date('now', '-120 days')`).all()) {
    add({ kind: 'billing_anomaly', severity: 'warn', property_id: r.property_id, entity_type: 'bill', entity_id: r.other, key: `pair${r.id}`,
      title: `Bills #${r.id} and #${r.other}: same vendor and amount within a week`, detail: `${usd.format(r.amount_cents / 100)} each. Check this is not a duplicate.` });
  }
  // Work orders billed more than once, or bills on work orders that were cancelled.
  for (const r of db.prepare(`SELECT w.id, w.property_id, w.title, COUNT(b.id) AS n FROM work_orders w JOIN bills b ON b.work_order_id = w.id AND b.status != 'void' WHERE w.status = 'cancelled' GROUP BY w.id`).all()) {
    add({ kind: 'billing_anomaly', severity: 'warn', property_id: r.property_id, entity_type: 'work_order', entity_id: r.id, title: `Cancelled work order "${r.title}" has ${r.n} bill(s)`, detail: 'Confirm the work was done before paying.' });
  }
}

// ----- delinquency risk (current residents) -----
function delinquencyScores() {
  const leases = db.prepare(`SELECT l.*, u.property_id, u.unit_number, p.name AS property_name, p.late_fee_grace_days FROM leases l JOIN units u ON u.id = l.unit_id
    JOIN properties p ON p.id = u.property_id WHERE l.status IN ('active', 'notice')`).all();
  const accounting = require('./accounting');
  return leases.map((l) => {
    const factors = [];
    let score = 0;
    const bal = accounting.leaseBalance(l.id);
    if (bal > 0) { const pts = Math.min(40, Math.round((bal / l.rent_cents) * 30)); score += pts; factors.push(`balance ${usd.format(bal / 100)} (+${pts})`); }
    const late = db.prepare(`SELECT COUNT(*) AS n FROM charges c WHERE c.lease_id = ? AND c.kind = 'rent' AND c.due_date >= date('now', '-365 days') AND (
        (c.status = 'open' AND date(c.due_date, '+' || ? || ' days') < date('now'))
        OR EXISTS (SELECT 1 FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id WHERE pa.charge_id = c.id AND p.received_on > date(c.due_date, '+' || ? || ' days')))`)
      .get(l.id, l.late_fee_grace_days, l.late_fee_grace_days).n;
    if (late) { const pts = Math.min(35, late * 8); score += pts; factors.push(`${late} late month(s) in 12 (+${pts})`); }
    const failed = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE lease_id = ? AND status IN ('failed', 'refunded') AND received_on >= date('now', '-365 days')").get(l.id).n;
    if (failed) { const pts = Math.min(25, failed * 12); score += pts; factors.push(`${failed} failed payment(s) (+${pts})`); }
    return { lease_id: l.id, property_id: l.property_id, property_name: l.property_name, unit_number: l.unit_number, balance_cents: bal, score: Math.min(100, score), factors };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
}

// ----- renewal (churn) risk -----
function churnScores({ days = 150 } = {}) {
  const leases = db.prepare(`SELECT l.*, u.property_id, u.unit_number, u.market_rent_cents, p.name AS property_name FROM leases l JOIN units u ON u.id = l.unit_id
    JOIN properties p ON p.id = u.property_id WHERE l.status IN ('active', 'notice') AND l.end_date IS NOT NULL AND l.end_date BETWEEN date('now') AND date('now', ?)`).all(`+${days} days`);
  return leases.map((l) => {
    const factors = [];
    let score = 15;
    factors.push('lease ends soon (+15)');
    if (l.status === 'notice') { score = 100; factors.push('notice given'); }
    const wo = db.prepare("SELECT COUNT(*) AS n, SUM(status NOT IN ('completed', 'cancelled')) AS open FROM work_orders WHERE unit_id = ? AND created_at >= datetime('now', '-365 days')").get(l.unit_id);
    if (wo.n >= 3) { const pts = Math.min(25, wo.n * 5); score += pts; factors.push(`${wo.n} repair requests this year (+${pts})`); }
    if (wo.open) { const pts = Math.min(20, wo.open * 10); score += pts; factors.push(`${wo.open} still open (+${pts})`); }
    const slow = db.prepare(`SELECT AVG(julianday(completed_at) - julianday(created_at)) AS d FROM work_orders WHERE unit_id = ? AND completed_at IS NOT NULL AND created_at >= datetime('now', '-365 days')`).get(l.unit_id).d;
    if (slow && slow > 7) { score += 10; factors.push(`repairs took ${Math.round(slow)} days on average (+10)`); }
    if (l.market_rent_cents && l.market_rent_cents > l.rent_cents * 1.08) { score += 15; factors.push(`market rent ${Math.round((l.market_rent_cents / l.rent_cents - 1) * 100)}% above current: a renewal increase may push them out (+15)`); }
    const tenureMonths = (Date.now() - Date.parse(l.start_date)) / (30.44 * 86400000);
    if (tenureMonths < 14) { score += 10; factors.push('first renewal (+10)'); }
    const unread = db.prepare(`SELECT COUNT(*) AS n FROM work_orders WHERE unit_id = ? AND priority IN ('high', 'emergency') AND created_at >= datetime('now', '-180 days')`).get(l.unit_id).n;
    if (unread) { score += 10; factors.push(`${unread} urgent issue(s) in 6 months (+10)`); }
    return { lease_id: l.id, property_id: l.property_id, property_name: l.property_name, unit_number: l.unit_number, end_date: l.end_date, score: Math.min(100, score), factors };
  }).sort((a, b) => b.score - a.score);
}

// ----- compliance -----
function compliance(add) {
  for (const r of db.prepare("SELECT * FROM jurisdiction_rules WHERE review_by IS NOT NULL AND review_by <= date('now', '+30 days')").all()) {
    add({ kind: 'regulatory', severity: r.review_by < new Date().toISOString().slice(0, 10) ? 'warn' : 'info', entity_type: 'jurisdiction_rule', entity_id: r.id,
      title: `Review the ${r.topic.replace('_', ' ')} rule for ${r.jurisdiction} (due ${r.review_by})`, detail: 'Laws change; confirm the rule against the official source and update it.' });
  }
  const rules = db.prepare("SELECT * FROM jurisdiction_rules WHERE effective_on IS NULL OR effective_on <= date('now')").all();
  const ruleFor = (topic, p) => rules.filter((r) => r.topic === topic && [p.city, p.state, `${p.city}, ${p.state}`].map((x) => String(x || '').toLowerCase()).includes(r.jurisdiction.toLowerCase()));
  const leases = db.prepare(`SELECT l.*, u.property_id, u.unit_number, p.city, p.state FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE l.status IN ('draft', 'pending_signature', 'active', 'notice')`).all();
  for (const l of leases) {
    for (const r of ruleFor('deposit', l)) {
      if (r.max_deposit_months && l.deposit_cents > l.rent_cents * r.max_deposit_months) {
        add({ kind: 'compliance', severity: 'high', property_id: l.property_id, entity_type: 'lease', entity_id: l.id, key: `dep${r.id}`,
          title: `Lease #${l.id}: deposit is more than ${r.max_deposit_months} months' rent (${r.jurisdiction} rule)`, detail: `${usd.format(l.deposit_cents / 100)} on rent of ${usd.format(l.rent_cents / 100)}. ${r.summary}` });
      }
    }
    for (const r of ruleFor('rent_increase', l)) {
      if (!r.max_increase_pct) continue;
      const prev = db.prepare(`SELECT rent_cents FROM leases WHERE unit_id = ? AND id != ? AND start_date < ? AND start_date >= date(?, '-13 months') ORDER BY start_date DESC LIMIT 1`).get(l.unit_id, l.id, l.start_date, l.start_date);
      if (prev && l.rent_cents > prev.rent_cents * (1 + r.max_increase_pct / 100)) {
        add({ kind: 'compliance', severity: 'high', property_id: l.property_id, entity_type: 'lease', entity_id: l.id, key: `inc${r.id}`,
          title: `Lease #${l.id}: rent rose ${Math.round((l.rent_cents / prev.rent_cents - 1) * 1000) / 10}%, above the ${r.max_increase_pct}% ${r.jurisdiction} limit`, detail: `${r.summary} Some limits apply only to the same resident or to certain buildings; check before acting.` });
      }
    }
  }
  for (const r of db.prepare(`SELECT ip.*, u.property_id FROM insurance_policies ip JOIN leases l ON l.id = ip.lease_id JOIN units u ON u.id = l.unit_id
      WHERE l.status IN ('active', 'notice') AND ip.expires_on < date('now') AND NOT EXISTS (SELECT 1 FROM insurance_policies x WHERE x.lease_id = ip.lease_id AND x.expires_on >= date('now'))`).all()) {
    add({ kind: 'insurance', severity: 'info', property_id: r.property_id, entity_type: 'lease', entity_id: r.lease_id, title: `Renters insurance for lease #${r.lease_id} expired ${r.expires_on}`, detail: 'Ask the resident for their renewed policy.' });
  }
}

/** Runs every check and closes items that are no longer found. */
function scan() {
  const found = new Set();
  const add = (item) => upsert(found, item);
  dataQuality(add);
  billing(add);
  compliance(add);
  for (const d of delinquencyScores().filter((x) => x.score >= 40)) {
    add({ kind: 'delinquency_risk', severity: d.score >= 70 ? 'high' : 'warn', property_id: d.property_id, entity_type: 'lease', entity_id: d.lease_id, score: d.score,
      title: `Lease #${d.lease_id} (${d.property_name} ${d.unit_number}): payment risk ${d.score}/100`, detail: `${d.factors.join('; ')}. Consider a friendly check-in or a payment plan.` });
  }
  for (const c of churnScores().filter((x) => x.score >= 45 && x.score < 100)) {
    add({ kind: 'renewal_risk', severity: c.score >= 70 ? 'warn' : 'info', property_id: c.property_id, entity_type: 'lease', entity_id: c.lease_id, score: c.score,
      title: `Lease #${c.lease_id} (${c.property_name} ${c.unit_number}) ends ${c.end_date}: renewal risk ${c.score}/100`, detail: `${c.factors.join('; ')}. Reach out early with a renewal offer.` });
  }
  const open = db.prepare("SELECT id, fingerprint FROM insights WHERE status = 'open'").all();
  const close = db.prepare("UPDATE insights SET status = 'resolved' WHERE id = ?");
  let resolved = 0;
  for (const o of open) if (!found.has(o.fingerprint)) { close.run(o.id); resolved++; }
  return { found: found.size, resolved };
}

function list(propertyIds, { isAdmin = false, status = 'open', kind = null } = {}) {
  const where = ['status = ?'];
  const params = [status];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (!isAdmin) {
    if (!propertyIds.length) return [];
    where.push(`property_id IN (${propertyIds.map(() => '?').join(',')})`);
    params.push(...propertyIds);
  }
  return db.prepare(`SELECT * FROM insights WHERE ${where.join(' AND ')} ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 500`).all(...params);
}

module.exports = { scan, list, delinquencyScores, churnScores };
