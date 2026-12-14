'use strict';
// Loans on a property: more than one per property (first and second
// mortgage, line of credit, seller note), each with lender, balance, rate,
// payment, escrow and maturity. The property's older single set of mortgage
// fields is kept in step both ways, so the owner's monthly picture, equity and
// API clients that read those fields keep working:
//   - loans -> property: lender and rate of the first lien, balance and
//     payment summed over active loans;
//   - property -> loans: with no loan yet, typing the mortgage fields creates
//     the first loan; with one active loan, changes go to that loan; with two
//     or more, the fields are a summary and are changed under Loans.

const { db } = require('../db');

const MORTGAGE = ['mortgage_lender', 'mortgage_balance_cents', 'mortgage_payment_cents', 'mortgage_rate_pct'];
const KINDS = ['fixed', 'adjustable', 'interest_only', 'balloon', 'line_of_credit', 'seller', 'other'];
const today = () => new Date().toISOString().slice(0, 10);
const daysUntil = (d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 864e5);

const activeLoans = (propertyId) => db.prepare("SELECT * FROM loans WHERE property_id = ? AND status = 'active' ORDER BY lien_position, id").all(propertyId);

/** Writes the loans' summary into the property's mortgage fields. */
function mirror(propertyId) {
  const all = db.prepare('SELECT COUNT(*) AS n FROM loans WHERE property_id = ?').get(propertyId).n;
  const act = activeLoans(propertyId);
  let v;
  if (act.length) {
    const sum = (k) => (act.some((l) => l[k] !== null) ? act.reduce((s, l) => s + (l[k] || 0), 0) : null);
    v = [act[0].lender, sum('balance_cents'), sum('payment_cents'), act[0].rate_pct];
  } else if (all) {
    const p = db.prepare('SELECT mortgage_lender, mortgage_rate_pct FROM properties WHERE id = ?').get(propertyId);
    v = [p.mortgage_lender, 0, 0, p.mortgage_rate_pct]; // everything paid off
  } else {
    v = [null, null, null, null];
  }
  db.prepare('UPDATE properties SET mortgage_lender = ?, mortgage_balance_cents = ?, mortgage_payment_cents = ?, mortgage_rate_pct = ? WHERE id = ?')
    .run(...v, propertyId);
}

const changedMortgage = (data, row) => MORTGAGE.filter((k) => k in data && (!row || data[k] !== row[k]));

/** Properties beforeWrite: with two or more active loans the mortgage fields are a summary only. */
function guardProperty(data, row) {
  if (!row || !changedMortgage(data, row).length) return;
  const n = activeLoans(row.id).length;
  if (n > 1) {
    const { ValidationError } = require('./resources');
    throw new ValidationError([`Mortgage: this property has ${n} loans. Change them under Loans.`]);
  }
}

/** Properties afterCreate / afterUpdate: carries mortgage field changes into the loan. */
function fromProperty(propertyId, before, ax) {
  const p = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
  const changed = changedMortgage(p, before);
  if (!changed.length) return;
  const act = activeLoans(propertyId);
  if (act.length === 1) {
    const l = act[0];
    const map = { mortgage_lender: 'lender', mortgage_balance_cents: 'balance_cents', mortgage_payment_cents: 'payment_cents', mortgage_rate_pct: 'rate_pct' };
    const sets = changed.map((k) => [map[k], k === 'mortgage_lender' ? (p[k] || l.lender) : p[k]]);
    db.prepare(`UPDATE loans SET ${sets.map(([c]) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...sets.map(([, v]) => v), l.id);
  } else if (!act.length && changed.some((k) => p[k] !== null && p[k] !== '' && p[k] !== 0)) {
    db.prepare('INSERT INTO loans (property_id, lender, balance_cents, payment_cents, rate_pct, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(propertyId, (p.mortgage_lender || '').trim() || 'Mortgage', p.mortgage_balance_cents, p.mortgage_payment_cents, p.mortgage_rate_pct, ax ? ax.userId : null);
  }
}

/** Loans panel on the property overview. */
function forProperty(propertyId) {
  const rows = db.prepare(`SELECT * FROM loans WHERE property_id = ?
    ORDER BY status = 'active' DESC, lien_position, id`).all(propertyId);
  const act = rows.filter((l) => l.status === 'active');
  const balance = act.reduce((s, l) => s + (l.balance_cents || 0), 0);
  const weighted = act.filter((l) => l.rate_pct !== null && l.balance_cents);
  const wBal = weighted.reduce((s, l) => s + l.balance_cents, 0);
  const next = act.filter((l) => l.maturity_on).sort((a, b) => a.maturity_on.localeCompare(b.maturity_on))[0] || null;
  return {
    rows: rows.map((l) => ({ ...l, days_to_maturity: l.maturity_on ? daysUntil(l.maturity_on) : null })),
    active: act.length,
    balance_cents: balance,
    payment_cents: act.reduce((s, l) => s + (l.payment_cents || 0), 0),
    escrow_cents: act.reduce((s, l) => s + (l.escrow_cents || 0), 0),
    rate_pct: wBal ? Math.round((weighted.reduce((s, l) => s + l.rate_pct * l.balance_cents, 0) / wBal) * 100) / 100 : null,
    next_maturity: next ? { id: next.id, lender: next.lender, date: next.maturity_on, days: daysUntil(next.maturity_on) } : null,
  };
}

/** Active loans maturing or resetting rate soon, for the property's key dates. */
function upcoming(propertyId, horizonDays) {
  return db.prepare(`SELECT id, lender, maturity_on, rate_resets_on FROM loans WHERE property_id = ? AND status = 'active'
    AND ((maturity_on IS NOT NULL AND maturity_on <= date('now', ?)) OR (rate_resets_on IS NOT NULL AND rate_resets_on BETWEEN date('now') AND date('now', ?)))`)
    .all(propertyId, `+${horizonDays} days`, `+${horizonDays} days`);
}

/** Who hears about a loan: admins, the property's owners, and staff on it whose role shows owner's financials. */
function recipients(propertyId) {
  const R = require('./resources');
  const ids = new Set(db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id));
  for (const r of db.prepare(`SELECT o.user_id FROM property_ownerships po JOIN owners o ON o.id = po.owner_id
    WHERE po.property_id = ? AND o.user_id IS NOT NULL`).all(propertyId)) ids.add(r.user_id);
  for (const r of db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(propertyId)) {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(r.user_id);
    if (u && R.accessFor(u).level('financials') !== 'none') ids.add(u.id);
  }
  return [...ids];
}

/** Daily: maturity 180, 90 and 30 days ahead and once matured; rate resets 60 and 14 days ahead. */
function remindMaturities() {
  const notify = require('./notify');
  const rows = db.prepare(`SELECT l.*, p.name AS property_name FROM loans l JOIN properties p ON p.id = l.property_id WHERE l.status = 'active'
    AND ((l.maturity_on IS NOT NULL AND l.maturity_on <= date('now', '+180 days'))
      OR (l.rate_resets_on IS NOT NULL AND l.rate_resets_on BETWEEN date('now') AND date('now', '+60 days')))`).all();
  let sent = 0;
  for (const l of rows) {
    const who = recipients(l.property_id);
    const msgs = [];
    if (l.maturity_on && daysUntil(l.maturity_on) <= 180) {
      const n = daysUntil(l.maturity_on);
      const stage = n < 0 ? 'matured' : n <= 30 ? '30' : n <= 90 ? '90' : '180';
      msgs.push({
        kind: 'loan_maturity', email: stage === '30' || stage === 'matured',
        title: n < 0 ? `${l.property_name}: ${l.lender} loan has matured` : `${l.property_name}: ${l.lender} loan matures in ${n} day${n === 1 ? '' : 's'}`,
        body: `Matures ${l.maturity_on}. Plan the payoff or refinance, then mark the loan paid off or refinanced.`,
        dedupeKey: `loan-maturity:${l.id}:${l.maturity_on}:${stage}`,
      });
    }
    if (l.rate_resets_on && daysUntil(l.rate_resets_on) >= 0 && daysUntil(l.rate_resets_on) <= 60) {
      const n = daysUntil(l.rate_resets_on);
      const stage = n <= 14 ? '14' : '60';
      msgs.push({
        kind: 'loan_rate_reset', email: stage === '14',
        title: `${l.property_name}: ${l.lender} rate resets in ${n} day${n === 1 ? '' : 's'}`,
        body: `The rate changes on ${l.rate_resets_on}. Update the rate and payment on the loan once the lender confirms them.`,
        dedupeKey: `loan-reset:${l.id}:${l.rate_resets_on}:${stage}`,
      });
    }
    for (const m of msgs) for (const uid of who) { notify.notify(uid, { ...m, link: `/app/loans/${l.id}` }); sent += 1; }
  }
  return `${rows.length} loans, ${sent} reminders`;
}

module.exports = { MORTGAGE, KINDS, activeLoans, mirror, guardProperty, fromProperty, forProperty, upcoming, recipients, remindMaturities };
