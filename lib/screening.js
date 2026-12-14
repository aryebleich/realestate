'use strict';
// Tenant screening with a consumer reporting agency (FCRA).
//
// - Agencies: the screening companies the company uses (for example
//   TransUnion SmartMove, or a local agency), with the address and phone that
//   an adverse action notice must give. Kept, never deleted; retired ones stay
//   on old applications.
// - Request: staff ask the applicant to complete screening with an agency. The
//   applicant gets an email with the agency's link (where the landlord's
//   account gives one) and enters their Social Security number there, never
//   here. The application shows "screening" until results come back.
// - Results are entered from the agency's report (credit score, its range and
//   key factors, evictions, income and identity checks). Provider APIs that
//   deliver results directly need a partner agreement with the agency; the
//   adapter for one goes here when such an agreement exists.
// - The adverse action notice names the agency and, where a credit score was
//   used, gives the score, its range, the date and the key factors (FCRA
//   section 615). The wording needs attorney review.

const { db } = require('../db');
const mailer = require('./mailer');

const REVIEW_NOTE = 'needs attorney review';
const err = (status, message) => Object.assign(new Error(message), { status });
const s = (v, max) => String(v ?? '').trim().slice(0, max);

/** Admins, and leasing staff with edit access to every property, manage the agency list. */
const canManage = (ax) => Boolean(ax && (ax.isAdmin || (ax.staff && ax.staff.allProperties && ax.level('leasing') === 'edit')));

const agencies = ({ all = false } = {}) => db.prepare(`SELECT * FROM screening_agencies ${all ? '' : 'WHERE active = 1'} ORDER BY is_default DESC, active DESC, name`).all();
const getAgency = (id) => db.prepare('SELECT * FROM screening_agencies WHERE id = ?').get(id) || null;
const defaultAgency = () => db.prepare('SELECT * FROM screening_agencies WHERE is_default = 1 AND active = 1').get() || null;

function cleanUrl(v, label) {
  const u = s(v, 500);
  if (!u) return '';
  let parsed;
  try { parsed = new URL(u); } catch { throw err(400, `${label}: enter a full web address starting with https://.`); }
  if (parsed.protocol !== 'https:') throw err(400, `${label}: the address must start with https://.`);
  return parsed.toString();
}

function saveAgency(input, id = null) {
  const a = {
    name: s(input.name, 120), address: s(input.address, 300), phone: s(input.phone, 40),
    website: cleanUrl(input.website, 'Website'), invite_url: cleanUrl(input.invite_url, 'Applicant link'),
  };
  if (!a.name) throw err(400, 'Enter the agency\'s name.');
  if (!a.address || !a.phone) throw err(400, 'Enter the agency\'s mailing address and phone: denial notices must give them.');
  const makeDefault = input.is_default === '1' || input.is_default === true;
  return require('./accounting').tx(() => {
    let rowId = id;
    if (id) {
      if (!getAgency(id)) throw err(404, 'No such agency.');
      db.prepare("UPDATE screening_agencies SET name = ?, address = ?, phone = ?, website = ?, invite_url = ?, updated_at = datetime('now') WHERE id = ?")
        .run(a.name, a.address, a.phone, a.website, a.invite_url, id);
    } else {
      rowId = Number(db.prepare('INSERT INTO screening_agencies (name, address, phone, website, invite_url) VALUES (?, ?, ?, ?, ?)')
        .run(a.name, a.address, a.phone, a.website, a.invite_url).lastInsertRowid);
    }
    if (makeDefault || !defaultAgency()) {
      db.prepare("UPDATE screening_agencies SET is_default = 0, updated_at = datetime('now') WHERE is_default = 1 AND id != ?").run(rowId);
      db.prepare("UPDATE screening_agencies SET is_default = 1, active = 1, updated_at = datetime('now') WHERE id = ?").run(rowId);
    }
    return getAgency(rowId);
  });
}

/** Retire (or bring back) an agency. Applications that used it keep it. */
function setActive(id, active) {
  const a = getAgency(id);
  if (!a) throw err(404, 'No such agency.');
  db.prepare("UPDATE screening_agencies SET active = ?, is_default = CASE WHEN ? = 0 THEN 0 ELSE is_default END, updated_at = datetime('now') WHERE id = ?").run(active ? 1 : 0, active ? 1 : 0, id);
  return getAgency(id);
}

const OPEN = ['submitted', 'screening', 'review'];

/** Ask the applicant to complete screening with an agency. */
function request(appId, agencyId, ax, { siteName = 'The property manager', statusUrl = '' } = {}) {
  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId);
  if (!app) throw err(404, 'No such application.');
  if (!OPEN.includes(app.status)) throw err(400, 'This application has already been decided.');
  const agency = getAgency(Number(agencyId)) || defaultAgency();
  if (!agency || !agency.active) throw err(400, 'Add a screening agency first (Leasing → Screening agencies).');
  const prop = db.prepare('SELECT name FROM properties WHERE id = ?').get(app.property_id);
  db.prepare(`UPDATE applications SET screening_agency_id = ?, screening_requested_at = datetime('now'),
    screening_status = CASE WHEN screening_status IN ('completed', 'manual') THEN screening_status ELSE 'requested' END,
    screening_provider = COALESCE(screening_provider, ?),
    status = CASE WHEN status = 'submitted' THEN 'screening' ELSE status END, updated_at = datetime('now') WHERE id = ?`).run(agency.id, agency.name, app.id);
  const how = agency.invite_url
    ? `Please complete it here:\n${agency.invite_url}\n\n${agency.name} will ask for your Social Security number and some questions to confirm who you are. Give these only on their site; we never ask for them by email.`
    : `${agency.name} will email you a link to complete it. They will ask for your Social Security number and some questions to confirm who you are; we never ask for them by email.`;
  mailer.queue({
    to: app.email, kind: 'screening_request', subject: `Next step for your application at ${prop.name}: screening`,
    body: `Hi ${app.first_name},\n\nThank you for applying at ${prop.name}. The next step is a tenant screening report from ${agency.name}, which you agreed to when you applied. ${how}\n\n`
      + `The same written criteria apply to every applicant.${statusUrl ? ` You can check your application here: ${statusUrl}` : ''}\n\n${siteName}`,
  });
  if (app.prospect_id) {
    db.prepare("INSERT INTO prospect_activities (prospect_id, kind, body, user_id) VALUES (?, 'system', ?, ?)").run(app.prospect_id, `Screening requested through ${agency.name}`, ax?.userId ?? null);
  }
  return agency;
}

/** Score factors: one per line, at most four (the number the law asks to be given). */
const factorsFrom = (v) => String(v || '').split(/\r?\n/).map((x) => x.trim().slice(0, 160)).filter(Boolean).slice(0, 4);

/** The agency an application's report came from, if any. */
const agencyFor = (app) => (app.screening_agency_id ? getAgency(app.screening_agency_id) : null);

/**
 * The adverse action notice. Names the agency and, if a credit score was used,
 * discloses it with its range, date and key factors. Needs attorney review.
 */
function adverseNotice(app, { decision, reason = '', conditions = '', siteName = 'The property manager', propertyName = '' }) {
  const sj = app.screening_json ? JSON.parse(app.screening_json) : {};
  const agency = agencyFor(app);
  const usedReport = Boolean(agency || sj.report_reference || sj.credit_score != null || sj.evictions_in_lookback != null);
  const lines = [`Dear ${app.first_name} ${app.last_name},`, '',
    `${decision === 'denied' ? 'We are unable to approve your application' : 'Your application was approved with conditions'} for ${propertyName}.`, '',
    `Reason: ${reason || conditions}`];
  if (conditions && decision !== 'denied') lines.push(`Conditions: ${conditions}`);
  lines.push('');
  if (usedReport) {
    lines.push(`This decision was based in whole or in part on information in a consumer report${sj.report_reference ? ` (reference ${sj.report_reference})` : ''}${agency ? ' from:' : '.'}`);
    if (agency) lines.push('', `  ${agency.name}`, ...agency.address.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => `  ${l}`), `  ${agency.phone}`, ...(agency.website ? [`  ${agency.website}`] : []));
    lines.push('');
    if (sj.credit_score != null) {
      const factors = Array.isArray(sj.score_factors) ? sj.score_factors : [];
      lines.push(`We also used a credit score. Your score: ${sj.credit_score} (scores range from ${sj.score_range || '300 to 850'})${sj.score_date ? `, as of ${sj.score_date}` : ''}.`);
      if (factors.length) lines.push('Key factors that hurt your score:', ...factors.map((f) => `  - ${f}`));
      lines.push('');
    }
  }
  lines.push(`Under the Fair Credit Reporting Act you have the right to a free copy of any consumer report used, from ${agency ? 'the agency named above' : 'the agency that provided it'}, if you ask within 60 days, and to dispute with the agency the accuracy or completeness of anything in it. The agency did not make this decision and cannot explain why it was made.`, '', siteName);
  return lines.join('\n');
}

/** Applications waiting on an agency for more than a week, for the leasing overview. */
function waiting(propertyIds) {
  if (!propertyIds.length) return [];
  return db.prepare(`SELECT a.id, a.first_name, a.last_name, a.screening_requested_at, g.name AS agency_name FROM applications a LEFT JOIN screening_agencies g ON g.id = a.screening_agency_id
    WHERE a.property_id IN (${propertyIds.map(() => '?').join(',')}) AND a.screening_status = 'requested' AND a.status IN ('screening', 'review')
    ORDER BY a.screening_requested_at`).all(...propertyIds);
}

module.exports = { REVIEW_NOTE, canManage, agencies, getAgency, defaultAgency, saveAgency, setActive, request, factorsFrom, agencyFor, adverseNotice, waiting };
