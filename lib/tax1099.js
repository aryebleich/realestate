'use strict';
// 1099-NEC filing preparation.
//
// - Payers: the business that files (a default, plus one per LLC; each
//   property files under its payer, or the default).
// - Vendor tax profiles: legal name, taxpayer number (TIN), mailing address
//   and whether the vendor is exempt (for example a corporation). Full TINs
//   are encrypted (lib/secretbox) in tax_id_secrets; pages only ever show the
//   last 4 digits.
// - Filings: one per payer and year. "Prepare" totals paid bills per vendor
//   for that payer's properties, flags what is missing, and lets staff leave
//   vendors out. The export is a CSV for an e-file service (full TINs, so it is
//   recorded who downloaded it and when). Staff then record the filing date,
//   service and confirmation number; a filed filing is locked.
// Which vendors must get a 1099, the threshold and exemptions are tax rules:
// confirm with a tax adviser. Only admins and accounting staff with edit access
// to all properties can see or change any of this beyond the review list.

const { db } = require('../db');
const box = require('./secretbox');
const chart = require('./chart');

const err = (status, message) => Object.assign(new Error(message), { status });
const canManage = (ax) => chart.canManage(ax);
const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP'.split(' '));
const thresholdFor = (year) => (year >= 2026 ? 200000 : 60000);
const s = (v, max = 120) => String(v ?? '').trim().slice(0, max);

/** Checks a TIN. Returns 9 digits or throws. */
function cleanTin(raw, type) {
  const d = String(raw || '').replace(/[\s-]/g, '');
  if (!/^\d{9}$/.test(d)) throw err(400, `Enter the ${type === 'ssn' ? 'Social Security number' : 'EIN'} as 9 digits.`);
  if (type === 'ssn') {
    // SSN or ITIN (ITINs start with 9). Only the patterns never issued are refused.
    const [area, g, n] = [d.slice(0, 3), d.slice(3, 5), d.slice(5)];
    if (area === '000' || area === '666' || (area[0] !== '9' && g === '00') || n === '0000') throw err(400, 'That is not a valid Social Security number.');
  } else if (d.startsWith('00')) {
    throw err(400, 'An EIN never starts with 00. Check the number.');
  }
  return d;
}
const formatTin = (d, type) => (type === 'ssn' ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : `${d.slice(0, 2)}-${d.slice(2)}`);
const mask = (last4, type) => (last4 ? (type === 'ssn' ? `•••-••-${last4}` : `••-•••${last4}`) : '');

function address(input) {
  const a = { address_line1: s(input.address_line1), address_line2: s(input.address_line2), city: s(input.city, 60), state: s(input.state, 2).toUpperCase(), zip: s(input.zip, 10) };
  if (a.state && !STATES.has(a.state)) throw err(400, 'Use the 2-letter state code.');
  if (a.zip && !/^\d{5}(-\d{4})?$/.test(a.zip)) throw err(400, 'Use a 5-digit ZIP code (or ZIP+4).');
  return a;
}
const addressDone = (r) => Boolean(r && r.address_line1 && r.city && r.state && r.zip);

function setTin(kind, refId, tin) {
  db.prepare('INSERT INTO tax_id_secrets (kind, ref_id, tin_enc) VALUES (?, ?, ?) ON CONFLICT (kind, ref_id) DO UPDATE SET tin_enc = excluded.tin_enc').run(kind, refId, box.seal(tin));
}
function getTin(kind, refId) {
  const r = db.prepare('SELECT tin_enc FROM tax_id_secrets WHERE kind = ? AND ref_id = ?').get(kind, refId);
  return r ? box.open(r.tin_enc) : null;
}

// ---------------------------------------------------------------- payers
const payers = () => db.prepare('SELECT * FROM tax_payers ORDER BY is_default DESC, name').all();
const getPayer = (id) => db.prepare('SELECT * FROM tax_payers WHERE id = ?').get(id) || null;

function savePayer(input, id = null) {
  const name = s(input.name, 120);
  if (!name) throw err(400, 'Enter the payer\'s legal name.');
  const tinType = input.tin_type === 'ssn' ? 'ssn' : 'ein';
  const a = address(input);
  const tin = s(input.tin) ? cleanTin(input.tin, tinType) : null;
  const existing = id ? getPayer(id) : null;
  if (id && !existing) throw err(404, 'No such payer.');
  if (!tin && !existing) throw err(400, `Enter the ${tinType === 'ssn' ? 'Social Security number' : 'EIN'}.`);
  const isDefault = input.is_default === '1' || input.is_default === true || payers().length === 0 ? 1 : 0;
  const fields = { name, tin_type: tinType, phone: s(input.phone, 30), email: s(input.email, 120), ...a };
  if (tin) fields.tin_last4 = tin.slice(-4);
  let pid = id;
  if (isDefault) db.prepare('UPDATE tax_payers SET is_default = 0 WHERE is_default = 1 AND id != ?').run(id || 0);
  if (existing) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE tax_payers SET ${keys.map((k) => `${k} = ?`).join(', ')}, is_default = MAX(is_default, ?), updated_at = datetime('now') WHERE id = ?`).run(...keys.map((k) => fields[k]), isDefault, id);
  } else {
    const keys = Object.keys(fields);
    pid = Number(db.prepare(`INSERT INTO tax_payers (${keys.join(', ')}, is_default) VALUES (${keys.map(() => '?').join(', ')}, ?)`).run(...keys.map((k) => fields[k]), isDefault).lastInsertRowid);
  }
  if (tin) setTin('payer', pid, tin);
  return getPayer(pid);
}

/** Which payer each property files under (null: the default). */
function setPropertyPayer(propertyId, payerId) {
  if (!payerId) return db.prepare('DELETE FROM tax_payer_properties WHERE property_id = ?').run(propertyId);
  if (!getPayer(payerId)) throw err(400, 'Choose a payer.');
  db.prepare('INSERT INTO tax_payer_properties (property_id, payer_id) VALUES (?, ?) ON CONFLICT (property_id) DO UPDATE SET payer_id = excluded.payer_id').run(propertyId, payerId);
}
const propertyPayers = () => db.prepare(`SELECT p.id, p.name, tpp.payer_id FROM properties p LEFT JOIN tax_payer_properties tpp ON tpp.property_id = p.id ORDER BY p.name`).all();

// ---------------------------------------------------------------- vendors
const profileFor = (vendorId) => db.prepare('SELECT * FROM vendor_tax_profiles WHERE vendor_id = ?').get(vendorId) || null;

function saveProfile(vendorId, input) {
  const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(vendorId);
  if (!v) throw err(404, 'No such vendor.');
  const tinType = input.tin_type === 'ssn' ? 'ssn' : 'ein';
  const tin = s(input.tin) ? cleanTin(input.tin, tinType) : null;
  const a = address(input);
  const fields = {
    legal_name: s(input.legal_name) || v.company_name, business_name: s(input.business_name), tin_type: tinType,
    exempt: input.exempt === '1' || input.exempt === true ? 1 : 0, exempt_reason: s(input.exempt_reason, 200), ...a,
  };
  if (tin) fields.tin_last4 = tin.slice(-4);
  const keys = Object.keys(fields);
  db.prepare(`INSERT INTO vendor_tax_profiles (vendor_id, ${keys.join(', ')}) VALUES (?, ${keys.map(() => '?').join(', ')})
    ON CONFLICT (vendor_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}, updated_at = datetime('now')`).run(vendorId, ...keys.map((k) => fields[k]));
  if (tin) setTin('vendor', vendorId, tin);
  // A hidden 0 plus the checkbox's 1 can arrive together: the last one wins.
  const w9 = [].concat(input.w9_on_file ?? []).pop();
  if (w9 !== undefined) db.prepare("UPDATE vendors SET w9_on_file = ?, updated_at = datetime('now') WHERE id = ?").run(w9 === '1' || w9 === true ? 1 : 0, vendorId);
  return profileFor(vendorId);
}

/** What stops a vendor's form from being filed. */
function problemsFor(v, p) {
  const out = [];
  if (!p || !p.tin_last4) out.push('no taxpayer number');
  if (!p || !p.legal_name) out.push('no legal name');
  if (!addressDone(p)) out.push('no mailing address');
  if (!v.w9_on_file) out.push('no W-9 on file');
  return out;
}

// ---------------------------------------------------------------- filings
const getFiling = (id) => db.prepare('SELECT * FROM tax1099_filings WHERE id = ?').get(id) || null;
const filingsFor = (year) => db.prepare(`SELECT f.*, p.name AS payer_name, (SELECT COUNT(*) FROM tax1099_forms x WHERE x.filing_id = f.id AND x.included = 1) AS forms,
    (SELECT COALESCE(SUM(amount_cents), 0) FROM tax1099_forms x WHERE x.filing_id = f.id AND x.included = 1) AS total_cents
  FROM tax1099_filings f JOIN tax_payers p ON p.id = f.payer_id WHERE f.year = ? AND f.status != 'void' ORDER BY p.name`).all(year);

/** Paid bills per vendor in a year for the properties one payer files for. */
function totals(year, payer) {
  const isDefault = payer.is_default === 1;
  return db.prepare(`SELECT b.vendor_id, SUM(b.amount_cents) AS paid_cents, COUNT(*) AS bills FROM bills b
    LEFT JOIN tax_payer_properties tpp ON tpp.property_id = b.property_id
    WHERE b.status = 'paid' AND b.vendor_id IS NOT NULL AND COALESCE(b.payment_method, '') != 'card' AND substr(b.paid_on, 1, 4) = ?
      AND (tpp.payer_id = ? ${isDefault ? 'OR tpp.payer_id IS NULL' : ''})
    GROUP BY b.vendor_id`).all(String(year), payer.id);
}

/** Creates or refreshes the draft filing for a payer and year. */
function prepare(year, payerId, userId) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw err(400, 'Choose a year.');
  const payer = getPayer(Number(payerId));
  if (!payer) throw err(400, 'Add a payer first (the business that files).');
  let f = db.prepare("SELECT * FROM tax1099_filings WHERE year = ? AND payer_id = ? AND form = 'nec' AND status != 'void'").get(y, payer.id);
  if (f && f.status === 'filed') throw err(400, 'This filing is already recorded as filed.');
  const threshold = thresholdFor(y);
  if (!f) f = getFiling(Number(db.prepare('INSERT INTO tax1099_filings (year, payer_id, threshold_cents, created_by) VALUES (?, ?, ?, ?)').run(y, payer.id, threshold, userId || null).lastInsertRowid));
  const rows = totals(y, payer).filter((r) => r.paid_cents >= f.threshold_cents);
  const keep = new Set(rows.map((r) => r.vendor_id));
  for (const old of db.prepare('SELECT * FROM tax1099_forms WHERE filing_id = ?').all(f.id)) {
    if (!keep.has(old.vendor_id)) db.prepare('DELETE FROM tax1099_forms WHERE id = ?').run(old.id);
  }
  for (const r of rows) {
    const p = profileFor(r.vendor_id);
    db.prepare(`INSERT INTO tax1099_forms (filing_id, vendor_id, amount_cents, bills, included) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (filing_id, vendor_id) DO UPDATE SET amount_cents = excluded.amount_cents, bills = excluded.bills,
        included = CASE WHEN excluded.included = 0 THEN 0 ELSE tax1099_forms.included END`).run(f.id, r.vendor_id, r.paid_cents, r.bills, p && p.exempt ? 0 : 1);
    // A vendor marked exempt since the last run is left off; other choices made on the page stay.
  }
  db.prepare("UPDATE tax1099_filings SET updated_at = datetime('now') WHERE id = ?").run(f.id);
  return getFiling(f.id);
}

/** A filing with each form, its vendor, profile and problems. */
function review(filingId) {
  const f = getFiling(filingId);
  if (!f) return null;
  const payer = getPayer(f.payer_id);
  const forms = db.prepare(`SELECT x.*, v.company_name, v.email, v.w9_on_file, v.user_id AS vendor_user_id FROM tax1099_forms x JOIN vendors v ON v.id = x.vendor_id WHERE x.filing_id = ? ORDER BY x.amount_cents DESC`).all(f.id)
    .map((x) => { const p = profileFor(x.vendor_id); return { ...x, profile: p, problems: problemsFor(x, p), deliveries: deliveriesFor(x.id), eConsent: hasConsent(consentFor(x.vendor_id)) }; });
  const included = forms.filter((x) => x.included);
  const payerProblems = [];
  if (!payer.tin_last4) payerProblems.push('no taxpayer number');
  if (!addressDone(payer)) payerProblems.push('no mailing address');
  const blocking = payerProblems.length + included.filter((x) => x.problems.some((p) => p !== 'no W-9 on file')).length;
  return { filing: f, payer, payerProblems, forms, included, total_cents: included.reduce((n, x) => n + x.amount_cents, 0), ready: blocking === 0 && included.length > 0 };
}

function setIncluded(filingId, vendorId, included, note = '') {
  const f = getFiling(filingId);
  if (!f || f.status !== 'draft') throw err(400, 'Only a draft filing can be changed.');
  db.prepare('UPDATE tax1099_forms SET included = ?, note = ? WHERE filing_id = ? AND vendor_id = ?').run(included ? 1 : 0, s(note, 200), filingId, vendorId);
}

const csvCell = (v) => { const t = String(v ?? ''); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"` : t; };
const EXPORT_COLUMNS = ['Form', 'Tax Year', 'Payer Name', 'Payer TIN Type', 'Payer TIN', 'Payer Address', 'Payer City', 'Payer State', 'Payer ZIP', 'Payer Phone',
  'Recipient Name', 'Recipient Business Name', 'Recipient TIN Type', 'Recipient TIN', 'Recipient Address', 'Recipient Address 2', 'Recipient City', 'Recipient State', 'Recipient ZIP',
  'Recipient Email', 'Account Number', 'Box 1 Nonemployee Compensation'];

/** The e-file CSV (full TINs). Refuses while anything blocking is missing. */
function exportCsv(filingId, userId) {
  const r = review(filingId);
  if (!r) throw err(404, 'No such filing.');
  if (!r.ready) throw err(400, 'Fix the items marked missing first (payer and each included vendor need a taxpayer number, legal name and mailing address).');
  const p = r.payer;
  const payerTin = formatTin(getTin('payer', p.id), p.tin_type);
  const lines = [EXPORT_COLUMNS.join(',')];
  for (const x of r.included) {
    const v = x.profile;
    lines.push([
      '1099-NEC', r.filing.year, p.name, p.tin_type.toUpperCase(), payerTin, [p.address_line1, p.address_line2].filter(Boolean).join(', '), p.city, p.state, p.zip, p.phone,
      v.legal_name, v.business_name, v.tin_type.toUpperCase(), formatTin(getTin('vendor', x.vendor_id), v.tin_type), v.address_line1, v.address_line2, v.city, v.state, v.zip,
      x.email, `V${x.vendor_id}`, (x.amount_cents / 100).toFixed(2),
    ].map(csvCell).join(','));
  }
  db.prepare("UPDATE tax1099_filings SET exported_at = datetime('now'), exported_by = ?, updated_at = datetime('now') WHERE id = ?").run(userId || null, filingId);
  return `${lines.join('\r\n')}\r\n`;
}

function markFiled(filingId, input) {
  const f = getFiling(filingId);
  if (!f || f.status !== 'draft') throw err(400, 'Only a draft filing can be marked filed.');
  if (!f.exported_at) throw err(400, 'Download the file for the e-file service first.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.filed_on || ''))) throw err(400, 'Enter the date it was filed.');
  db.prepare("UPDATE tax1099_filings SET status = 'filed', filed_on = ?, filed_via = ?, confirmation = ?, updated_at = datetime('now') WHERE id = ?").run(input.filed_on, s(input.filed_via, 80), s(input.confirmation, 120), filingId);
  return getFiling(filingId);
}

function voidFiling(filingId) {
  const f = getFiling(filingId);
  if (!f || f.status !== 'draft') throw err(400, 'Only a draft filing can be thrown away. A filed one needs a correction with the IRS.');
  db.prepare("UPDATE tax1099_filings SET status = 'void', updated_at = datetime('now') WHERE id = ?").run(filingId);
}

// ---------------------------------------------------------------- recipient copies
// Vendors get their copy by mail, or electronically if they agreed in their
// portal. The consent wording and the copy layout need tax adviser review
// (IRS Publication 1179 rules for substitute statements and Publication 1220
// rules for electronic furnishing).
const CONSENT_VERSION = '2026-12';
const CONSENT_POINTS = [
  'You will get your Form 1099 in your portal instead of on paper, starting with the next form we issue, until you withdraw this consent.',
  'You can ask for a paper copy at any time by messaging us, at no cost.',
  'You can withdraw your consent here at any time; withdrawing is confirmed in writing and applies to forms not yet furnished.',
  'To view and print the form you need a web browser and a printer, or a way to save the page as a PDF. If that changes, tell us.',
  'Your form stays available in the portal through October 15 of the following year.',
];
const REVIEW_NOTE = 'needs tax adviser review';

const consentFor = (vendorId) => db.prepare('SELECT * FROM vendor_e_consents WHERE vendor_id = ?').get(vendorId) || null;
const hasConsent = (c) => Boolean(c && !c.withdrawn_at);

/** The vendor (signed in) agrees to, or withdraws from, electronic delivery. */
function setConsent(vendorId, userId, give) {
  const v = db.prepare('SELECT * FROM vendors WHERE id = ? AND user_id = ?').get(vendorId, userId);
  if (!v) throw err(404, 'No such vendor.');
  if (give) {
    db.prepare(`INSERT INTO vendor_e_consents (vendor_id, user_id, consent_version, consented_at) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT (vendor_id) DO UPDATE SET user_id = excluded.user_id, consent_version = excluded.consent_version, consented_at = excluded.consented_at, withdrawn_at = NULL, updated_at = datetime('now')`).run(vendorId, userId, CONSENT_VERSION);
  } else {
    db.prepare("UPDATE vendor_e_consents SET withdrawn_at = datetime('now'), updated_at = datetime('now') WHERE vendor_id = ? AND withdrawn_at IS NULL").run(vendorId);
  }
  return consentFor(vendorId);
}

const getForm = (id) => db.prepare('SELECT * FROM tax1099_forms WHERE id = ?').get(id) || null;
const deliveriesFor = (formId) => db.prepare('SELECT * FROM tax1099_deliveries WHERE form_id = ? ORDER BY id').all(formId);

/** What a recipient copy shows. Recipient number truncated, as recipient copies may be. */
function copyFor(formId) {
  const x = getForm(formId);
  if (!x || !x.included) return null;
  const f = getFiling(x.filing_id);
  if (!f || f.status === 'void') return null;
  const payer = getPayer(f.payer_id);
  const v = profileFor(x.vendor_id);
  if (!v || !v.tin_last4) return null;
  const payerTin = getTin('payer', payer.id);
  return {
    form: x, filing: f, year: f.year,
    payer: { name: payer.name, lines: [payer.address_line1, payer.address_line2, `${payer.city}, ${payer.state} ${payer.zip}`].filter((l) => l && l.trim() !== ',').map(String), phone: payer.phone, tin: payerTin ? formatTin(payerTin, payer.tin_type) : '' },
    recipient: { name: v.legal_name, business: v.business_name, lines: [v.address_line1, v.address_line2, `${v.city}, ${v.state} ${v.zip}`].filter((l) => l && l.trim() !== ','), tin: v.tin_type === 'ssn' ? `XXX-XX-${v.tin_last4}` : `XX-XXX${v.tin_last4}` },
    account: `V${x.vendor_id}`, box1_cents: x.amount_cents, box4_cents: 0,
  };
}

/** Records a copy furnished. Electronic needs the vendor's consent and a portal account. */
function deliver(filingId, vendorId, { method, delivered_on }, ax) {
  const r = review(filingId);
  if (!r) throw err(404, 'No such filing.');
  const x = r.forms.find((f) => f.vendor_id === Number(vendorId));
  if (!x || !x.included) throw err(400, 'This vendor is not on the filing.');
  if (x.problems.some((p) => p !== 'no W-9 on file') || r.payerProblems.length) throw err(400, 'Add the missing tax details before sending copies.');
  const on = /^\d{4}-\d{2}-\d{2}$/.test(String(delivered_on || '')) ? delivered_on : new Date().toISOString().slice(0, 10);
  if (method === 'electronic') {
    const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(x.vendor_id);
    if (!v.user_id) throw err(400, 'This vendor has no portal account. Mail the copy instead.');
    if (!hasConsent(consentFor(v.id))) throw err(400, 'This vendor has not agreed to electronic delivery in their portal. Mail the copy instead.');
    db.prepare("INSERT INTO tax1099_deliveries (form_id, method, delivered_on, recorded_by) VALUES (?, 'electronic', ?, ?)").run(x.id, on, ax?.userId ?? null);
    require('./notify').notify(v.user_id, {
      kind: 'tax_form', title: `Your ${r.filing.year} Form 1099-NEC is ready`, body: `From ${r.payer.name}. Open it in your portal to view or print it.`,
      link: `/app/portal/tax-forms/${x.id}`, dedupeKey: `tax-form:${x.id}:${on}`, email: true,
    });
  } else if (method === 'mail') {
    db.prepare("INSERT INTO tax1099_deliveries (form_id, method, delivered_on, recorded_by) VALUES (?, 'mail', ?, ?)").run(x.id, on, ax?.userId ?? null);
  } else throw err(400, 'Choose mail or electronic.');
  return deliveriesFor(x.id);
}

/** Forms a vendor user may open in their portal (sent electronically to them). */
function formsForVendorUser(userId) {
  return db.prepare(`SELECT x.id, f.year, p.name AS payer_name, x.amount_cents, MIN(d.delivered_on) AS delivered_on
    FROM tax1099_forms x JOIN tax1099_filings f ON f.id = x.filing_id AND f.status != 'void' JOIN tax_payers p ON p.id = f.payer_id
    JOIN vendors v ON v.id = x.vendor_id AND v.user_id = ? JOIN tax1099_deliveries d ON d.form_id = x.id AND d.method = 'electronic'
    WHERE x.included = 1 GROUP BY x.id ORDER BY f.year DESC, p.name`).all(userId);
}

/** A vendor opens their copy: allowed only if it was sent to them electronically. */
function openForVendor(formId, userId) {
  const ok = formsForVendorUser(userId).some((f) => f.id === Number(formId));
  if (!ok) return null;
  db.prepare("UPDATE tax1099_deliveries SET first_viewed_at = datetime('now') WHERE form_id = ? AND method = 'electronic' AND first_viewed_at IS NULL").run(formId);
  return copyFor(formId);
}

module.exports = {
  canManage, thresholdFor, cleanTin, formatTin, mask, payers, getPayer, savePayer, setPropertyPayer, propertyPayers, profileFor, saveProfile, problemsFor,
  getFiling, filingsFor, prepare, review, setIncluded, exportCsv, markFiled, voidFiling, EXPORT_COLUMNS, getTin,
  CONSENT_VERSION, CONSENT_POINTS, REVIEW_NOTE, consentFor, hasConsent, setConsent, getForm, deliveriesFor, copyFor, deliver, formsForVendorUser, openForVendor,
};
