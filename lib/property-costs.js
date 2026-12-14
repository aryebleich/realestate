'use strict';
// Property tax by year and the owner's insurance policies on a property.
//
// The property's older single fields (tax per year, next tax due, insurance
// company, policy number, premium, renewal date) are kept in step both ways,
// the same way as loans (lib/loans.js):
//   - records -> property: tax per year is the latest year's bill, next tax
//     due is the earliest unpaid installment; insurance shows the main
//     property policy (soonest renewal) and the total premium of active
//     policies;
//   - property -> records: with no record yet, typing the fields creates the
//     first one; with one, changes go to it; with two or more, the fields are
//     a summary and are changed under Property tax or Insurance policies.

const { db } = require('../db');

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const today = () => new Date().toISOString().slice(0, 10);
const daysUntil = (d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 864e5);
const sumOrNull = (rows, k) => (rows.some((r) => r[k] !== null) ? rows.reduce((s, r) => s + (r[k] || 0), 0) : null);

// ------------------------------------------------------------------ specs
const TAX = {
  table: 'property_taxes',
  fields: ['property_tax_annual_cents', 'property_tax_due_on'],
  what: 'tax records by year', where: 'Property tax',
  records: (pid) => db.prepare('SELECT * FROM property_taxes WHERE property_id = ? ORDER BY tax_year DESC, id DESC').all(pid),
  summary(rows) {
    if (!rows.length) return [null, null];
    const latest = rows.filter((r) => r.tax_year === rows[0].tax_year);
    return [sumOrNull(latest, 'bill_cents'), nextUnpaid(rows)[0]?.due_on || null];
  },
  /** One record: tax per year is its bill; next due is its next unpaid installment. */
  apply(rec, p, changed) {
    const sets = {};
    if (changed.includes('property_tax_annual_cents')) sets.bill_cents = p.property_tax_annual_cents;
    if (changed.includes('property_tax_due_on')) sets[rec.first_paid_on ? 'second_due_on' : 'first_due_on'] = p.property_tax_due_on;
    return sets;
  },
  create(pid, p, uid) {
    const year = Number((p.property_tax_due_on || today()).slice(0, 4));
    db.prepare(`INSERT INTO property_taxes (property_id, tax_year, bill_cents, first_amount_cents, first_due_on, created_by)
      VALUES (?, ?, ?, ?, ?, ?)`).run(pid, year, p.property_tax_annual_cents, p.property_tax_due_on ? p.property_tax_annual_cents : null, p.property_tax_due_on, uid);
  },
};

const INS = {
  table: 'property_policies',
  fields: ['insurance_carrier', 'insurance_policy_number', 'insurance_premium_annual_cents', 'insurance_renews_on'],
  what: 'insurance policies', where: 'Insurance policies',
  records: (pid) => db.prepare(`SELECT * FROM property_policies WHERE property_id = ?
    ORDER BY status = 'active' DESC, kind = 'property' DESC, renews_on IS NULL, renews_on, id`).all(pid),
  summary(rows, p) {
    if (!rows.length) return [null, null, null, null];
    const act = rows.filter((r) => r.status === 'active');
    if (!act.length) return [p.insurance_carrier, p.insurance_policy_number, 0, null]; // none in force
    return [act[0].carrier, act[0].policy_number, sumOrNull(act, 'premium_cents'), act[0].renews_on];
  },
  apply(rec, p, changed) {
    const map = { insurance_carrier: 'carrier', insurance_policy_number: 'policy_number', insurance_premium_annual_cents: 'premium_cents', insurance_renews_on: 'renews_on' };
    const sets = {};
    for (const k of changed) {
      if (k === 'insurance_carrier') sets.carrier = (p[k] || '').trim() || rec.carrier;
      else if (k === 'insurance_policy_number') sets.policy_number = p[k] || '';
      else sets[map[k]] = p[k];
    }
    return sets;
  },
  create(pid, p, uid) {
    db.prepare(`INSERT INTO property_policies (property_id, carrier, policy_number, premium_cents, renews_on, created_by)
      VALUES (?, ?, ?, ?, ?, ?)`).run(pid, (p.insurance_carrier || '').trim() || 'Property insurance', p.insurance_policy_number || '', p.insurance_premium_annual_cents, p.insurance_renews_on, uid);
  },
};

/** Unpaid installments (with a due date), soonest first. */
function nextUnpaid(rows) {
  const out = [];
  for (const r of rows) {
    for (const [n, k] of [[1, 'first'], [2, 'second']]) {
      if (r[`${k}_due_on`] && !r[`${k}_paid_on`]) out.push({ tax: r, n, due_on: r[`${k}_due_on`], amount_cents: r[`${k}_amount_cents`] });
    }
  }
  return out.sort((a, b) => a.due_on.localeCompare(b.due_on));
}

// ------------------------------------------------------------------ keeping in step
function mirror(spec, propertyId) {
  const p = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
  if (!p) return;
  const v = spec.summary(spec.records(propertyId), p);
  db.prepare(`UPDATE properties SET ${spec.fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`).run(...v, propertyId);
}
const mirrorTax = (pid) => mirror(TAX, pid);
const mirrorInsurance = (pid) => mirror(INS, pid);

const norm = (v) => (v === '' ? null : v);
const changedIn = (spec, data, row) => spec.fields.filter((k) => k in data && (!row || norm(data[k]) !== norm(row[k])));

/** Properties beforeWrite: with two or more records the fields are a summary only. */
function guardProperty(data, row) {
  if (!row) return;
  const errors = [];
  for (const spec of [TAX, INS]) {
    if (!changedIn(spec, data, row).length) continue;
    const n = spec.records(row.id).length;
    if (n > 1) errors.push(`${spec.where}: this property has ${n} ${spec.what}. Change them under ${spec.where}.`);
  }
  if (errors.length) {
    const { ValidationError } = require('./resources');
    throw new ValidationError(errors);
  }
}

/** Properties afterCreate / afterUpdate: carries field changes into the record. */
function fromProperty(propertyId, before, ax) {
  const p = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);
  for (const spec of [TAX, INS]) {
    const changed = changedIn(spec, p, before);
    if (!changed.length) continue;
    const recs = spec.records(propertyId);
    if (recs.length === 1) {
      const sets = spec.apply(recs[0], p, changed);
      const cols = Object.keys(sets);
      if (cols.length) db.prepare(`UPDATE ${spec.table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => sets[c]), recs[0].id);
      mirror(spec, propertyId);
    } else if (!recs.length && changed.some((k) => p[k] !== null && p[k] !== '')) {
      spec.create(propertyId, p, ax ? ax.userId : null);
      mirror(spec, propertyId);
    }
  }
}

// ------------------------------------------------------------------ the overview box
function forProperty(propertyId) {
  const years = TAX.records(propertyId);
  const byYear = [];
  for (const r of years) {
    const prev = years.find((x) => x.tax_year === r.tax_year - 1 && x.parcel_number === r.parcel_number);
    byYear.push({ ...r, assessed_change_pct: prev && prev.assessed_value_cents && r.assessed_value_cents
      ? Math.round(((r.assessed_value_cents - prev.assessed_value_cents) / prev.assessed_value_cents) * 1000) / 10 : null });
  }
  const unpaid = nextUnpaid(years).map((u) => ({ id: u.tax.id, year: u.tax.tax_year, n: u.n, due_on: u.due_on, amount_cents: u.amount_cents, paid_by: u.tax.paid_by, days: daysUntil(u.due_on) }));
  const policies = INS.records(propertyId).map((r) => ({ ...r, days_to_renewal: r.renews_on ? daysUntil(r.renews_on) : null }));
  const active = policies.filter((r) => r.status === 'active');
  return {
    taxes: byYear.slice(0, 6), taxYears: years.length, unpaid,
    policies: policies.filter((r) => r.status === 'active' || (r.renews_on && daysUntil(r.renews_on) > -400)).slice(0, 8),
    premium_cents: active.reduce((s, r) => s + (r.premium_cents || 0), 0),
    activePolicies: active.length,
    nextRenewal: active.filter((r) => r.renews_on).sort((a, b) => a.renews_on.localeCompare(b.renews_on))[0] || null,
  };
}

/** Key dates for the property overview (only for people who see owner's financials). */
function upcoming(propertyId, horizonDays) {
  const end = new Date(Date.now() + horizonDays * 864e5).toISOString().slice(0, 10);
  const out = [];
  for (const u of nextUnpaid(TAX.records(propertyId))) {
    if (u.due_on > end) continue;
    out.push({ date: u.due_on < today() ? today() : u.due_on, kind: u.due_on < today() ? 'Property tax overdue' : 'Property tax due',
      label: `${u.tax.tax_year} installment ${u.n}${u.tax.paid_by === 'escrow' ? ' · paid from escrow' : ''}`, href: `/app/property_taxes/${u.tax.id}`, tone: 'bad' });
  }
  for (const p of INS.records(propertyId)) {
    if (p.status !== 'active' || !p.renews_on || p.renews_on > end) continue;
    out.push({ date: p.renews_on < today() ? today() : p.renews_on, kind: p.renews_on < today() ? 'Insurance lapsed' : 'Insurance renews',
      label: `${p.carrier}${p.kind !== 'property' ? ` · ${p.kind.replace('_', ' ')}` : ''}`, href: `/app/property_policies/${p.id}`, tone: 'bad' });
  }
  return out;
}

const hasRecords = (propertyId) => ({
  tax: Boolean(db.prepare('SELECT 1 FROM property_taxes WHERE property_id = ? LIMIT 1').get(propertyId)),
  insurance: Boolean(db.prepare('SELECT 1 FROM property_policies WHERE property_id = ? LIMIT 1').get(propertyId)),
});

// ------------------------------------------------------------------ actions
/** Marks one installment paid (today unless a date is given). Caller checks access. */
function markPaid(taxId, n, date = today()) {
  if (![1, 2].includes(n)) throw bad('Pick installment 1 or 2.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw bad('Enter the date paid.');
  const k = n === 1 ? 'first' : 'second';
  const r = db.prepare('SELECT * FROM property_taxes WHERE id = ?').get(taxId);
  if (!r) throw bad('Tax record not found.');
  if (!r[`${k}_due_on`] && !r[`${k}_amount_cents`]) throw bad(`This tax year has no installment ${n}.`);
  db.prepare(`UPDATE property_taxes SET ${k}_paid_on = ?, updated_at = datetime('now') WHERE id = ?`).run(date, taxId);
  mirrorTax(r.property_id);
  return r.property_id;
}

/** Copies a policy forward a year: the old one expires, the new one starts on its renewal date. */
function renewPolicy(policyId, { premium_cents, uid } = {}) {
  const p = db.prepare('SELECT * FROM property_policies WHERE id = ?').get(policyId);
  if (!p) throw bad('Policy not found.');
  if (p.status !== 'active' || !p.renews_on) throw bad('Only an active policy with a renewal date can be renewed.');
  const next = new Date(`${p.renews_on}T00:00:00Z`); next.setUTCFullYear(next.getUTCFullYear() + 1);
  db.exec('SAVEPOINT renew');
  try {
    db.prepare("UPDATE property_policies SET status = 'expired', updated_at = datetime('now') WHERE id = ?").run(p.id);
    const id = db.prepare(`INSERT INTO property_policies (property_id, carrier, policy_number, kind, coverage_cents, liability_cents, deductible_cents,
        premium_cents, starts_on, renews_on, paid_by, agent_name, agent_email, agent_phone, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(p.property_id, p.carrier, p.policy_number, p.kind, p.coverage_cents,
      p.liability_cents, p.deductible_cents, premium_cents ?? p.premium_cents, p.renews_on, next.toISOString().slice(0, 10), p.paid_by,
      p.agent_name, p.agent_email, p.agent_phone, uid || null).id;
    db.exec('RELEASE renew');
    mirrorInsurance(p.property_id);
    return { id, property_id: p.property_id };
  } catch (e) { db.exec('ROLLBACK TO renew'); db.exec('RELEASE renew'); throw e; }
}

// ------------------------------------------------------------------ reminders
/**
 * Daily. Tax installments the owner pays: 30 and 7 days before and when late.
 * Appeal deadlines: 30 and 7 days before. Insurance: 60, 30 and 7 days before
 * renewal and once it has lapsed. To admins, the property's owners and staff
 * whose role includes owner's financials.
 */
function remind() {
  const notify = require('./notify');
  const { recipients } = require('./loans');
  const send = (pid, msg) => { let n = 0; for (const uid of recipients(pid)) { notify.notify(uid, msg); n += 1; } return n; };
  let sent = 0;
  const stageOf = (days, steps) => (days < 0 ? 'late' : String(steps.find((s) => days <= s)));

  const taxes = db.prepare(`SELECT t.*, p.name AS property_name FROM property_taxes t JOIN properties p ON p.id = t.property_id
    WHERE (t.paid_by = 'owner' AND ((t.first_due_on IS NOT NULL AND t.first_paid_on IS NULL AND t.first_due_on <= date('now', '+30 days'))
        OR (t.second_due_on IS NOT NULL AND t.second_paid_on IS NULL AND t.second_due_on <= date('now', '+30 days'))))
       OR (t.appeal_deadline_on BETWEEN date('now') AND date('now', '+30 days'))`).all();
  for (const t of taxes) {
    if (t.paid_by === 'owner') {
      for (const u of nextUnpaid([t])) {
        const d = daysUntil(u.due_on);
        if (d > 30) continue;
        const stage = stageOf(d, [7, 30]);
        sent += send(t.property_id, {
          kind: 'property_tax', email: stage !== '30', link: `/app/property_taxes/${t.id}`,
          title: d < 0 ? `${t.property_name}: ${t.tax_year} property tax installment ${u.n} is late` : `${t.property_name}: property tax due in ${d} day${d === 1 ? '' : 's'}`,
          body: `${t.tax_year} installment ${u.n}, due ${u.due_on}. Mark it paid on the tax record once it is paid.`,
          dedupeKey: `property-tax:${t.id}:${u.n}:${u.due_on}:${stage}`,
        });
      }
    }
    if (t.appeal_deadline_on && daysUntil(t.appeal_deadline_on) >= 0 && daysUntil(t.appeal_deadline_on) <= 30) {
      const d = daysUntil(t.appeal_deadline_on);
      const stage = stageOf(d, [7, 30]);
      sent += send(t.property_id, {
        kind: 'property_tax_appeal', email: stage === '7', link: `/app/property_taxes/${t.id}`,
        title: `${t.property_name}: last day to appeal the ${t.tax_year} assessment in ${d} day${d === 1 ? '' : 's'}`,
        body: `Appeal deadline ${t.appeal_deadline_on}. Appeal rules and deadlines differ by county (needs tax adviser review).`,
        dedupeKey: `property-tax-appeal:${t.id}:${t.appeal_deadline_on}:${stage}`,
      });
    }
  }

  const policies = db.prepare(`SELECT pp.*, p.name AS property_name FROM property_policies pp JOIN properties p ON p.id = pp.property_id
    WHERE pp.status = 'active' AND pp.renews_on IS NOT NULL AND pp.renews_on <= date('now', '+60 days')`).all();
  for (const pp of policies) {
    const d = daysUntil(pp.renews_on);
    const stage = stageOf(d, [7, 30, 60]);
    sent += send(pp.property_id, {
      kind: 'property_insurance', email: stage === '7' || stage === 'late', link: `/app/property_policies/${pp.id}`,
      title: d < 0 ? `${pp.property_name}: ${pp.carrier} policy has lapsed` : `${pp.property_name}: ${pp.carrier} policy renews in ${d} day${d === 1 ? '' : 's'}`,
      body: d < 0 ? `It was due to renew ${pp.renews_on}. Renew it, or mark it expired if it was replaced.` : `Renews ${pp.renews_on}. Check the premium and coverage with the agent, then press Renew on the policy.`,
      dedupeKey: `property-insurance:${pp.id}:${pp.renews_on}:${stage}`,
    });
  }
  return `${taxes.length} tax, ${policies.length} insurance, ${sent} reminders`;
}

module.exports = { TAX, INS, nextUnpaid, mirrorTax, mirrorInsurance, guardProperty, fromProperty, forProperty, upcoming, hasRecords, markPaid, renewPolicy, remind };
