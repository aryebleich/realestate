'use strict';
// Leasing: public applications, screening against written criteria, human
// decisions with adverse-action notices, lease documents from a template and
// electronic signatures.
//
// Fair housing: the same written criteria apply to every applicant; the app
// never decides on its own. Criminal history is not screened by default (no
// blanket bans; HUD 2016 guidance). Screening reports come from a consumer
// reporting agency under the FCRA; until one is connected, staff enter
// results by hand ("manual").

const crypto = require('node:crypto');
const { db } = require('../db');
const accounting = require('./accounting');
const workflows = require('./workflows');
const mailer = require('./mailer');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const err400 = (errors) => Object.assign(new Error(errors.join(' ')), { status: 400, errors });

function policy(propertyId) {
  return db.prepare('SELECT * FROM screening_policies WHERE property_id = ?').get(propertyId)
    || { property_id: propertyId, income_multiple: 3, min_credit_score: null, eviction_lookback_years: null, application_fee_cents: 0, criteria_text: '' };
}

function savePolicy(propertyId, input) {
  const num = (v, lo, hi, { int = false } = {}) => {
    if (v === '' || v === undefined || v === null) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi || (int && !Number.isInteger(n))) throw err400([`Value ${v} must be between ${lo} and ${hi}.`]);
    return n;
  };
  const p = {
    income_multiple: num(input.income_multiple, 0, 10) ?? 3,
    min_credit_score: num(input.min_credit_score, 300, 850, { int: true }),
    eviction_lookback_years: num(input.eviction_lookback_years, 0, 10, { int: true }),
    application_fee_cents: Math.round((num(input.application_fee, 0, 1000) ?? 0) * 100),
    criteria_text: String(input.criteria_text || '').slice(0, 5000),
  };
  db.prepare(`INSERT INTO screening_policies (property_id, income_multiple, min_credit_score, eviction_lookback_years, application_fee_cents, criteria_text)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (property_id) DO UPDATE SET income_multiple = excluded.income_multiple, min_credit_score = excluded.min_credit_score,
    eviction_lookback_years = excluded.eviction_lookback_years, application_fee_cents = excluded.application_fee_cents, criteria_text = excluded.criteria_text, updated_at = datetime('now')`)
    .run(propertyId, p.income_multiple, p.min_credit_score, p.eviction_lookback_years, p.application_fee_cents, p.criteria_text);
  return policy(propertyId);
}

/** Units that can be applied for: vacant or on notice, with a rent to show. */
function openUnits(propertyId) {
  return db.prepare(`SELECT id, unit_number, bedrooms, bathrooms, market_rent_cents FROM units WHERE property_id = ? AND status IN ('vacant', 'notice', 'make_ready') ORDER BY unit_number`).all(propertyId);
}

/** Public application form. Returns the application and a private status link token. */
function submitApplication(propertyId, input, { ip = null } = {}) {
  const prop = db.prepare('SELECT id, name FROM properties WHERE id = ?').get(propertyId);
  if (!prop) return null;
  const s = (k, max = 200) => String(input[k] ?? '').trim().slice(0, max);
  const errors = [];
  const a = {
    first_name: s('first_name', 80), last_name: s('last_name', 80), email: s('email'), phone: s('phone', 40),
    current_address: s('current_address', 300), employer: s('employer', 120), pets: s('pets', 200),
    requested_move_in: s('requested_move_in', 10) || null,
    occupants: Number.parseInt(input.occupants, 10) || 1,
    monthly_income_cents: null,
    unit_id: Number.parseInt(input.unit_id, 10) || null,
  };
  if (!a.first_name || !a.last_name) errors.push('Enter your first and last name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) errors.push('Enter a valid email address.');
  if (a.requested_move_in && !/^\d{4}-\d{2}-\d{2}$/.test(a.requested_move_in)) errors.push('Move-in date must be a date.');
  if (a.occupants < 1 || a.occupants > 20) errors.push('Occupants must be between 1 and 20.');
  if (input.monthly_income) {
    const c = Math.round(Number(String(input.monthly_income).replace(/[$,\s]/g, '')) * 100);
    if (!Number.isFinite(c) || c < 0) errors.push('Monthly income must be an amount.');
    else a.monthly_income_cents = c;
  }
  if (a.unit_id && !db.prepare('SELECT 1 FROM units WHERE id = ? AND property_id = ?').get(a.unit_id, propertyId)) errors.push('Choose a unit at this property.');
  if (!input.consent) errors.push('Please agree to the screening authorization.');
  if (errors.length) throw err400(errors);
  const token = newToken();
  const details = { references: s('references', 1000), vehicles: s('vehicles', 200), notes: s('notes', 2000) };
  const row = accounting.tx(() => {
    const { id } = db.prepare(`INSERT INTO applications (property_id, unit_id, first_name, last_name, email, phone, current_address, employer, monthly_income_cents,
        requested_move_in, occupants, pets, details_json, consent_at, consent_ip, access_token_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?) RETURNING id`)
      .get(propertyId, a.unit_id, a.first_name, a.last_name, a.email, a.phone, a.current_address, a.employer, a.monthly_income_cents,
        a.requested_move_in, a.occupants, a.pets, JSON.stringify(details), ip ? String(ip).slice(0, 64) : null, sha256(token));
    // Link to (or create) the prospect's guest card.
    let prospect = db.prepare("SELECT id FROM prospects WHERE property_id = ? AND email = ? AND email != '' ORDER BY id DESC").get(propertyId, a.email);
    if (!prospect) {
      prospect = db.prepare("INSERT INTO prospects (property_id, unit_id, first_name, last_name, email, phone, source, stage) VALUES (?, ?, ?, ?, ?, ?, 'website', 'applied') RETURNING id")
        .get(propertyId, a.unit_id, a.first_name, a.last_name, a.email, a.phone);
    } else db.prepare("UPDATE prospects SET stage = 'applied', updated_at = datetime('now'), last_activity_at = datetime('now') WHERE id = ?").run(prospect.id);
    db.prepare("INSERT INTO prospect_activities (prospect_id, kind, body) VALUES (?, 'application', ?)").run(prospect.id, `Application #${id} submitted`);
    db.prepare('UPDATE applications SET prospect_id = ? WHERE id = ?').run(prospect.id, id);
    const app = getApplication(id);
    evaluate(id);
    workflows.fire('application.submitted', { entityType: 'application', entity: app, propertyId });
    return app;
  });
  mailer.queue({ to: a.email, kind: 'application_received', subject: `We received your application for ${prop.name}`,
    body: `Hi ${a.first_name},\n\nThanks for applying. We review every application against the same written criteria and will contact you soon.\n\nApplication #${row.id}` });
  return { application: row, token };
}

const getApplication = (id) => db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
const byToken = (token) => (token ? db.prepare('SELECT * FROM applications WHERE access_token_hash = ?').get(sha256(String(token))) : null);

/**
 * Applies the property's written criteria to what is known. Each criterion
 * passes, fails or needs information. This is a checklist for staff, not a
 * decision.
 */
function evaluate(appId) {
  const a = getApplication(appId);
  const p = policy(a.property_id);
  const s = a.screening_json ? JSON.parse(a.screening_json) : {};
  const rent = a.unit_id ? db.prepare('SELECT market_rent_cents FROM units WHERE id = ?').get(a.unit_id)?.market_rent_cents : null;
  const checks = [];
  if (p.income_multiple > 0) {
    if (!rent) checks.push({ criterion: `Income at least ${p.income_multiple}× rent`, result: 'info', detail: 'No rent set for the unit.' });
    else if (a.monthly_income_cents === null) checks.push({ criterion: `Income at least ${p.income_multiple}× rent`, result: 'info', detail: 'Income not given.' });
    else {
      const need = Math.round(rent * p.income_multiple);
      const verified = s.income_verified ? ' (verified)' : ' (stated, not yet verified)';
      checks.push({ criterion: `Income at least ${p.income_multiple}× rent (${usd.format(need / 100)})`, result: a.monthly_income_cents >= need ? 'pass' : 'fail', detail: `${usd.format(a.monthly_income_cents / 100)}/month${verified}` });
    }
  }
  if (p.min_credit_score) {
    checks.push(s.credit_score == null
      ? { criterion: `Credit score at least ${p.min_credit_score}`, result: 'info', detail: 'Awaiting screening report.' }
      : { criterion: `Credit score at least ${p.min_credit_score}`, result: s.credit_score >= p.min_credit_score ? 'pass' : 'fail', detail: `Score ${s.credit_score}` });
  }
  if (p.eviction_lookback_years !== null && p.eviction_lookback_years !== undefined) {
    checks.push(s.evictions_in_lookback == null
      ? { criterion: `No eviction judgments in ${p.eviction_lookback_years} years`, result: 'info', detail: 'Awaiting screening report.' }
      : { criterion: `No eviction judgments in ${p.eviction_lookback_years} years`, result: s.evictions_in_lookback ? 'fail' : 'pass', detail: s.evictions_in_lookback ? `${s.evictions_in_lookback} found` : 'none found' });
  }
  if (s.identity_verified !== undefined) checks.push({ criterion: 'Identity verified', result: s.identity_verified ? 'pass' : 'fail', detail: '' });
  const summary = checks.some((c) => c.result === 'fail') ? 'does_not_meet' : checks.some((c) => c.result === 'info') ? 'incomplete' : 'meets';
  const evalJson = { checks, summary, at: new Date().toISOString() };
  db.prepare("UPDATE applications SET evaluation_json = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(evalJson), appId);
  return evalJson;
}

/** Staff record screening results by hand (or a provider adapter stores them). */
function recordScreening(appId, input, ax) {
  const a = getApplication(appId);
  if (!a || ['converted', 'withdrawn'].includes(a.status)) return null;
  const num = (v) => (v === '' || v === undefined ? null : Number(v));
  const s = {
    credit_score: num(input.credit_score),
    evictions_in_lookback: num(input.evictions_in_lookback),
    income_verified: input.income_verified ? true : false,
    identity_verified: input.identity_verified === undefined ? undefined : Boolean(input.identity_verified),
    report_reference: String(input.report_reference || '').slice(0, 120),
    entered_by: ax.userId,
  };
  if (s.credit_score !== null && !(Number.isInteger(s.credit_score) && s.credit_score >= 300 && s.credit_score <= 850)) throw err400(['Credit score must be 300–850.']);
  if (s.evictions_in_lookback !== null && !(Number.isInteger(s.evictions_in_lookback) && s.evictions_in_lookback >= 0)) throw err400(['Evictions must be a whole number.']);
  db.prepare("UPDATE applications SET screening_json = ?, screening_status = 'manual', screening_provider = 'manual', status = CASE WHEN status IN ('submitted', 'screening') THEN 'review' ELSE status END, updated_at = datetime('now') WHERE id = ?")
    .run(JSON.stringify(s), appId);
  return evaluate(appId);
}

/**
 * A person decides. Denials (or approvals with conditions) send an adverse
 * action notice naming the reason and the consumer's FCRA rights.
 */
function decide(appId, { decision, reason = '', conditions = '' }, ax, { siteName = 'The property manager' } = {}) {
  const a = getApplication(appId);
  if (!a) return null;
  if (!['submitted', 'screening', 'review'].includes(a.status)) throw err400(['This application has already been decided.']);
  if (!['approved', 'denied'].includes(decision)) throw err400(['Choose approve or deny.']);
  const why = String(reason).trim().slice(0, 1000);
  if (decision === 'denied' && !why) throw err400(['Give the reason for the denial (it goes in the adverse action notice).']);
  const adverse = decision === 'denied' || Boolean(String(conditions).trim());
  accounting.tx(() => {
    db.prepare(`UPDATE applications SET status = ?, decision_by = ?, decision_at = datetime('now'), decision_reason = ?, adverse_action_at = CASE WHEN ? THEN datetime('now') ELSE NULL END, updated_at = datetime('now') WHERE id = ?`)
      .run(decision, ax.userId, [why, conditions && `Conditions: ${String(conditions).slice(0, 500)}`].filter(Boolean).join(' '), adverse ? 1 : 0, appId);
    if (a.prospect_id) db.prepare("UPDATE prospects SET stage = ?, updated_at = datetime('now') WHERE id = ?").run(decision === 'approved' ? 'approved' : 'lost', a.prospect_id);
  });
  const prop = db.prepare('SELECT name FROM properties WHERE id = ?').get(a.property_id);
  if (adverse) {
    const s = a.screening_json ? JSON.parse(a.screening_json) : {};
    mailer.queue({
      to: a.email, kind: 'adverse_action', subject: `Your rental application for ${prop.name}`,
      body: `Dear ${a.first_name} ${a.last_name},\n\n${decision === 'denied' ? 'We are unable to approve your application' : 'Your application was approved with conditions'} for ${prop.name}.\n\nReason: ${why || conditions}\n${conditions && decision !== 'denied' ? `Conditions: ${conditions}\n` : ''}\n`
        + `${s.report_reference ? `This decision was based in whole or in part on information in a consumer report (reference ${s.report_reference}). ` : ''}`
        + 'Under the Fair Credit Reporting Act you have the right to a free copy of any consumer report used, from the agency that provided it, if you ask within 60 days, and to dispute the accuracy or completeness of anything in it. The agency did not make this decision and cannot explain why it was made.\n\n'
        + `${siteName}`,
    });
  } else {
    mailer.queue({ to: a.email, kind: 'application_approved', subject: `Your application for ${prop.name} was approved`, body: `Hi ${a.first_name},\n\nGood news: your application was approved. We will send your lease to sign shortly.` });
  }
  return getApplication(appId);
}

// ---------------------------------------------------------------------------
// Lease documents and e-signatures
// ---------------------------------------------------------------------------
function fill(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? ''));
}

function leaseDocument(leaseId, { siteName = '' } = {}) {
  const l = db.prepare(`SELECT l.*, u.unit_number, u.property_id, p.name AS property_name, p.address_line1, p.city, p.state, p.postal_code, p.late_fee_cents, p.late_fee_pct, p.late_fee_grace_days
    FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(leaseId);
  const residents = db.prepare("SELECT r.first_name || ' ' || r.last_name AS n FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? AND lr.role != 'occupant'").all(leaseId).map((r) => r.n);
  const owners = db.prepare('SELECT o.name FROM property_ownerships po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = ?').all(l.property_id).map((o) => o.name);
  const tpl = db.prepare('SELECT body FROM lease_templates ORDER BY id LIMIT 1').get().body;
  const fee = [l.late_fee_cents ? usd.format(l.late_fee_cents / 100) : '', l.late_fee_pct ? `${l.late_fee_pct}% of rent` : ''].filter(Boolean).join(' plus ') || 'none';
  return fill(tpl, {
    today: new Date().toISOString().slice(0, 10), owner_names: owners.join(', ') || 'the owner', site_name: siteName, resident_names: residents.join(', ') || '(residents)',
    unit_number: l.unit_number, property_name: l.property_name, property_address: [l.address_line1, l.city, l.state, l.postal_code].filter(Boolean).join(', '),
    start_date: l.start_date, end_date: l.end_date || 'month to month', rent: usd.format(l.rent_cents / 100), rent_due_day: l.rent_due_day,
    grace_days: l.late_fee_grace_days, late_fee: fee, deposit: usd.format(l.deposit_cents / 100), notes: l.notes || '',
  });
}

/**
 * Approved application → draft lease with the applicant as primary resident,
 * the deposit charge, and a signature request. Returns the signing links.
 */
function convertToLease(appId, { start_date, end_date = null, rent_cents, deposit_cents = 0, rent_due_day = 1 }, ax, { siteName = '' } = {}) {
  const a = getApplication(appId);
  if (!a) return null;
  if (a.status !== 'approved') throw err400(['Only approved applications become leases.']);
  if (!a.unit_id) throw err400(['Choose the unit on the application first.']);
  const R = require('./resources');
  return accounting.tx(() => {
    const lease = R.create(ax, 'leases', { unit_id: a.unit_id, status: 'pending_signature', start_date, end_date, rent_cents, deposit_cents, rent_due_day });
    let resident = db.prepare('SELECT * FROM residents WHERE email = ? ORDER BY id DESC').get(a.email);
    if (!resident) resident = R.create(ax, 'residents', { first_name: a.first_name, last_name: a.last_name, email: a.email, ...(a.phone ? { phone: a.phone } : {}) });
    db.prepare("INSERT OR IGNORE INTO lease_residents (lease_id, resident_id, role) VALUES (?, ?, 'primary')").run(lease.id, resident.id);
    if (deposit_cents > 0) accounting.createCharge({ lease_id: lease.id, kind: 'deposit', amount_cents: deposit_cents, due_date: start_date, description: 'Security deposit' }, ax.userId);
    db.prepare("UPDATE applications SET status = 'converted', lease_id = ?, updated_at = datetime('now') WHERE id = ?").run(lease.id, appId);
    if (a.prospect_id) db.prepare("UPDATE prospects SET stage = 'leased', updated_at = datetime('now') WHERE id = ?").run(a.prospect_id);
    const sig = requestSignatures(lease.id, ax, { siteName });
    return { lease, ...sig };
  });
}

/** Creates a signature request for a lease: every adult on it plus the manager. */
function requestSignatures(leaseId, ax, { siteName = '' } = {}) {
  const text = leaseDocument(leaseId, { siteName });
  db.prepare("UPDATE signature_requests SET status = 'voided' WHERE entity_type = 'lease' AND entity_id = ? AND status = 'pending'").run(leaseId);
  const { id } = db.prepare("INSERT INTO signature_requests (entity_type, entity_id, title, document_text, document_sha256, created_by) VALUES ('lease', ?, ?, ?, ?, ?) RETURNING id")
    .get(leaseId, `Lease #${leaseId}`, text, sha256(text), ax.userId);
  const signers = db.prepare(`SELECT r.first_name || ' ' || r.last_name AS name, r.email, CASE lr.role WHEN 'cosigner' THEN 'cosigner' WHEN 'guarantor' THEN 'cosigner' ELSE 'resident' END AS role
    FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? AND lr.role != 'occupant' AND r.email != ''`).all(leaseId);
  const me = db.prepare('SELECT display_name, email FROM users WHERE id = ?').get(ax.userId);
  if (me?.email) signers.push({ name: me.display_name, email: me.email, role: 'landlord' });
  if (!signers.some((s) => s.role !== 'landlord')) throw err400(['Add the residents (with email addresses) to the lease first.']);
  const links = [];
  const ins = db.prepare('INSERT INTO signature_signers (request_id, name, email, role, token_hash) VALUES (?, ?, ?, ?, ?)');
  for (const s of signers) {
    const token = newToken();
    ins.run(id, s.name, s.email, s.role, sha256(token));
    links.push({ ...s, token });
  }
  db.prepare("UPDATE leases SET status = 'pending_signature', updated_at = datetime('now') WHERE id = ? AND status = 'draft'").run(leaseId);
  return { requestId: id, links };
}

function signerByToken(token) {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM signature_signers WHERE token_hash = ?').get(sha256(String(token)));
  if (!s) return null;
  const req = db.prepare('SELECT * FROM signature_requests WHERE id = ?').get(s.request_id);
  return { signer: s, request: req };
}

function markViewed(signerId) {
  db.prepare("UPDATE signature_signers SET viewed_at = COALESCE(viewed_at, datetime('now')) WHERE id = ?").run(signerId);
}

/** Records a signature (ESIGN/UETA: consent to sign electronically, intent, record of the exact text). */
function sign(token, { signed_name, consent, document_sha256 }, { ip, userAgent }) {
  const found = signerByToken(token);
  if (!found) return null;
  const { signer, request } = found;
  if (request.status !== 'pending') throw err400(['This document is no longer open for signing.']);
  if (signer.signed_at) throw err400(['You have already signed.']);
  if (!consent) throw err400(['Agree to sign electronically to continue.']);
  const typed = String(signed_name || '').trim();
  if (typed.toLowerCase() !== signer.name.trim().toLowerCase()) throw err400([`Type your full name exactly as shown: ${signer.name}`]);
  if (document_sha256 !== request.document_sha256) throw err400(['The document changed since you opened it. Reload and review it again.']);
  return accounting.tx(() => {
    db.prepare("UPDATE signature_signers SET consent_at = datetime('now'), signed_at = datetime('now'), signed_name = ?, ip = ?, user_agent = ? WHERE id = ?")
      .run(typed.slice(0, 120), ip ? String(ip).slice(0, 64) : null, String(userAgent || '').slice(0, 300), signer.id);
    const left = db.prepare('SELECT COUNT(*) AS n FROM signature_signers WHERE request_id = ? AND signed_at IS NULL').get(request.id).n;
    if (left === 0) {
      db.prepare("UPDATE signature_requests SET status = 'completed', completed_at = datetime('now') WHERE id = ?").run(request.id);
      if (request.entity_type === 'lease') {
        db.prepare("UPDATE leases SET status = 'active', updated_at = datetime('now') WHERE id = ? AND status = 'pending_signature'").run(request.entity_id);
        db.prepare("UPDATE units SET status = 'occupied', updated_at = datetime('now') WHERE id = (SELECT unit_id FROM leases WHERE id = ?) AND date('now') >= (SELECT start_date FROM leases WHERE id = ?)").run(request.entity_id, request.entity_id);
        const lease = db.prepare('SELECT l.*, u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?').get(request.entity_id);
        workflows.fire('lease.signed', { entityType: 'lease', entity: lease, propertyId: lease.property_id });
      }
    }
    return { completed: left === 0, request: db.prepare('SELECT * FROM signature_requests WHERE id = ?').get(request.id) };
  });
}

function signatureStatus(entityType, entityId) {
  const req = db.prepare('SELECT * FROM signature_requests WHERE entity_type = ? AND entity_id = ? ORDER BY id DESC LIMIT 1').get(entityType, entityId);
  if (!req) return null;
  return { ...req, signers: db.prepare('SELECT id, name, email, role, viewed_at, signed_at, ip FROM signature_signers WHERE request_id = ? ORDER BY id').all(req.id) };
}

/** Funnel: prospects by stage and source, and conversion between stages. */
function funnel(propertyIds, { days = 90 } = {}) {
  if (!propertyIds.length) return { stages: [], sources: [], total: 0 };
  const ph = propertyIds.map(() => '?').join(',');
  const since = `-${days} days`;
  const order = ['new', 'contacted', 'tour_scheduled', 'toured', 'applied', 'approved', 'leased'];
  const rank = Object.fromEntries(order.map((s, i) => [s, i]));
  const rows = db.prepare(`SELECT stage, source FROM prospects WHERE property_id IN (${ph}) AND created_at >= datetime('now', ?)`).all(...propertyIds, since);
  // "Reached" counts a prospect at every stage up to the one they are in now (lost ones at "new").
  const reached = order.map((s) => ({ stage: s, count: rows.filter((r) => r.stage !== 'lost' && rank[r.stage] >= rank[s]).length + (s === 'new' ? rows.filter((r) => r.stage === 'lost').length : 0) }));
  const sources = {};
  for (const r of rows) {
    sources[r.source] ||= { source: r.source, leads: 0, leased: 0 };
    sources[r.source].leads++;
    if (r.stage === 'leased') sources[r.source].leased++;
  }
  return { stages: reached, lost: rows.filter((r) => r.stage === 'lost').length, sources: Object.values(sources).sort((a, b) => b.leads - a.leads), total: rows.length, days };
}

module.exports = {
  policy, savePolicy, openUnits, submitApplication, getApplication, byToken, evaluate, recordScreening, decide,
  leaseDocument, convertToLease, requestSignatures, signerByToken, markViewed, sign, signatureStatus, funnel, sha256, newToken,
};
