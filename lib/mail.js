'use strict';
// Physical mail (an adapter for Lob). Off until LOB_API_KEY is set; without it
// letters are printed from the browser and mailed by hand, as before.
//
// Staff press "Mail it" on a collection letter or a 1099 recipient copy. The
// letter is rendered to HTML here and sent to Lob, which prints it, puts it in
// a double-window envelope and posts it first class (certified mail is an
// option for collection letters, at extra cost). Lob test keys (test_...) make
// no real mail, so a server can be tried safely.
//
// One mail_pieces row per piece keeps the service's id and the latest tracking
// state; the nightly job asks Lob for updates until the piece is delivered,
// returned or 45 days old. Logs show counts only, never names or addresses.

const { db } = require('../db');

const API = 'https://api.lob.com/v1';
const err = (status, message) => Object.assign(new Error(message), { status });
const enabled = (env = process.env) => Boolean(env.LOB_API_KEY);
const testMode = (env = process.env) => String(env.LOB_API_KEY || '').startsWith('test_');

// The HTTP client; tests swap it for a recorded one.
const adapter = { fetch: (...a) => fetch(...a) };

const MAIL_TYPES = { usps_first_class: 'First class', certified: 'Certified (extra cost)' };
const STATUS_LABEL = {
  sending: 'Sending', sent: 'With the printer', mailed: 'Mailed', in_transit: 'In transit', delivered: 'Delivered',
  returned: 'Returned to sender', failed: 'Failed', cancelled: 'Cancelled',
};
const FINAL = new Set(['delivered', 'returned', 'failed', 'cancelled']);
// Lob tracking event names, mapped to our states.
const EVENT_STATUS = {
  Mailed: 'mailed', 'In Transit': 'in_transit', 'In Local Area': 'in_transit', 'Processed for Delivery': 'in_transit', 'Re-Routed': 'in_transit',
  Delivered: 'delivered', 'Returned to Sender': 'returned',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cut = (s, n) => String(s || '').trim().slice(0, n);

/** A Lob address from our fields. Name or company must be there; Lob allows 40 characters. */
function address({ name, company, line1, line2, city, state, zip }) {
  const a = { address_line1: cut(line1, 64), address_city: cut(city, 200), address_state: cut(state, 2).toUpperCase(), address_zip: cut(zip, 10), address_country: 'US' };
  if (name) a.name = cut(name, 40);
  if (company) a.company = cut(company, 40);
  if (line2) a.address_line2 = cut(line2, 64);
  return a;
}
function addressProblem(a, who) {
  if (!a.name && !a.company) return `${who}: no name.`;
  if (!a.address_line1 || !a.address_city || !/^[A-Z]{2}$/.test(a.address_state) || !/^\d{5}(-?\d{4})?$/.test(a.address_zip)) return `${who}: the street, city, two-letter state and ZIP code are all needed.`;
  return null;
}
const oneLine = (a) => [a.name, a.company, a.address_line1, a.address_line2, `${a.address_city}, ${a.address_state} ${a.address_zip}`].filter(Boolean).join(', ');

/** The page Lob prints. The top of page one stays clear for the envelope window. */
function page(inner) {
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'body{font-family:Helvetica,Arial,sans-serif;font-size:11pt;line-height:1.45;color:#111;margin:0}'
    + '.first{padding-top:3in;margin:.5in}.body{white-space:pre-wrap}h1{font-size:14pt;margin:0 0 .15in}'
    + 'table{border-collapse:collapse;width:100%;margin:.15in 0}td,th{border:1px solid #444;padding:4pt 6pt;text-align:left;vertical-align:top;font-size:10pt}'
    + '.small{font-size:9pt;color:#333}</style></head><body><div class="first">'
    + inner + '</div></body></html>';
}

// ------------------------------------------------------------------ sources
const longDate = (d) => new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${String(d).slice(0, 10)}T00:00:00Z`));

/** A collection letter: to the tenants at the unit, from the property. */
function collectionLetter(letterId) {
  const C = require('./collections');
  const letter = C.getLetter(letterId);
  if (!letter) return null;
  const head = C.letterHead(letter.case_id);
  const p = db.prepare('SELECT name, address_line1, city, state, postal_code FROM properties WHERE id = ?').get(head.property_id) || {};
  const place = { line1: p.address_line1, city: p.city, state: p.state, zip: p.postal_code };
  const to = address({ name: head.tenants || 'Resident', line2: head.unit_number ? `Unit ${head.unit_number}` : '', ...place });
  const from = address({ company: p.name || head.property_name, ...place });
  const html = page(`<p>${esc(longDate(letter.created_at))}</p><h1>${esc(C.LETTERS[letter.kind].name)}</h1><div class="body">${esc(letter.body)}</div>`);
  return { to, from, html, propertyId: head.property_id, caseId: letter.case_id, description: `${C.LETTERS[letter.kind].short} letter` };
}

/** A 1099-NEC Copy B: to the vendor's mailing address, from the payer. */
function taxCopy(formId) {
  const T = require('./tax1099');
  const c = T.copyFor(formId);
  if (!c) return null;
  const payer = T.getPayer(c.filing.payer_id);
  const v = T.profileFor(c.form.vendor_id);
  const to = address({ name: v.legal_name, company: v.business_name && v.business_name !== v.legal_name ? v.business_name : '', line1: v.address_line1, line2: v.address_line2, city: v.city, state: v.state, zip: v.zip });
  const from = address({ company: payer.name, line1: payer.address_line1, line2: payer.address_line2, city: payer.city, state: payer.state, zip: payer.zip });
  const money = (n) => (n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const html = page(`<h1>Form 1099-NEC, tax year ${esc(c.year)} · Copy B, for recipient</h1>
<table><tr><th>Payer</th><td>${esc(c.payer.name)}<br>${c.payer.lines.map(esc).join('<br>')}${c.payer.phone ? `<br>${esc(c.payer.phone)}` : ''}</td></tr>
<tr><th>Payer's TIN</th><td>${esc(c.payer.tin)}</td></tr>
<tr><th>Recipient</th><td>${esc(c.recipient.name)}${c.recipient.business ? `<br>${esc(c.recipient.business)}` : ''}<br>${c.recipient.lines.map(esc).join('<br>')}</td></tr>
<tr><th>Recipient's TIN</th><td>${esc(c.recipient.tin)}</td></tr>
<tr><th>Account number</th><td>${esc(c.account)}</td></tr>
<tr><th>1 Nonemployee compensation</th><td>$ ${money(c.box1_cents)}</td></tr>
<tr><th>4 Federal income tax withheld</th><td>$ ${money(c.box4_cents)}</td></tr></table>
<p class="small">This is important tax information and is being furnished to the IRS. If you are required to file a return, report this income on it. Your taxpayer number is shortened on this copy for your protection; the payer reported the full number. State filing, if any, is not shown here.</p>`);
  return { to, from, html, filingId: c.filing.id, vendorId: c.form.vendor_id, description: `1099-NEC ${c.year}` };
}

const SOURCES = { collection_letter: collectionLetter, tax1099: taxCopy };

// ------------------------------------------------------------------ Lob
function auth(env = process.env) { return `Basic ${Buffer.from(`${env.LOB_API_KEY}:`).toString('base64')}`; }

async function lob(method, path, body, { idempotencyKey } = {}) {
  const headers = { authorization: auth(), accept: 'application/json' };
  if (body) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  let res;
  try {
    res = await adapter.fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  } catch {
    throw err(502, 'The mail service did not answer. Try again in a few minutes.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw err(res.status >= 500 ? 502 : 400, `The mail service refused the letter: ${cut(data?.error?.message || `status ${res.status}`, 200)}`);
  return data;
}

const getPiece = (id) => db.prepare('SELECT * FROM mail_pieces WHERE id = ?').get(id) || null;
const piecesFor = (source, sourceId) => db.prepare('SELECT * FROM mail_pieces WHERE source = ? AND source_id = ? ORDER BY id DESC').all(source, sourceId);
const live = (source, sourceId) => db.prepare("SELECT * FROM mail_pieces WHERE source = ? AND source_id = ? AND status NOT IN ('failed', 'cancelled') ORDER BY id DESC LIMIT 1").get(source, sourceId) || null;

/**
 * Sends one letter. The caller has already checked the staff member may.
 * Refuses a second live piece for the same letter, so a double click mails once.
 */
async function send(source, sourceId, { mail_type = 'usps_first_class' } = {}, ax = null) {
  if (!enabled()) throw err(400, 'Mailing from here is not set up on this server (LOB_API_KEY). Print the letter and mail it.');
  const build = SOURCES[source];
  if (!build) throw err(400, 'Unknown letter.');
  if (!MAIL_TYPES[mail_type] || (mail_type === 'certified' && source !== 'collection_letter')) throw err(400, 'Choose first class or certified.');
  const doc = build(Number(sourceId));
  if (!doc) throw err(404, 'No such letter.');
  const problem = addressProblem(doc.to, 'Recipient') || addressProblem(doc.from, 'Return address');
  if (problem) throw err(400, `${problem} Fix the address, then mail it.`);
  if (live(source, sourceId)) throw err(400, 'This letter has already been mailed.');
  const id = Number(db.prepare('INSERT INTO mail_pieces (source, source_id, to_name, to_address, mail_type, sent_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(source, sourceId, doc.to.name || doc.to.company, oneLine(doc.to), mail_type, ax?.userId ?? null).lastInsertRowid);
  const body = {
    description: doc.description, to: doc.to, from: doc.from, file: doc.html, color: false, double_sided: true,
    use_type: 'operational', address_placement: 'top_first_page', metadata: { piece: String(id) },
  };
  if (mail_type === 'certified') body.extra_service = 'certified';
  try {
    const r = await lob('POST', '/letters', body, { idempotencyKey: `terrastone-mail-${id}` });
    db.prepare("UPDATE mail_pieces SET provider_id = ?, status = 'sent', expected_on = ?, updated_at = datetime('now') WHERE id = ?")
      .run(cut(r.id, 64) || null, r.expected_delivery_date || null, id);
  } catch (e) {
    db.prepare("UPDATE mail_pieces SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ?").run(cut(e.message, 300), id);
    throw e;
  }
  afterSend(source, doc, getPiece(id), ax);
  return getPiece(id);
}

/** Records the mailing where staff look: the case timeline, or the 1099 delivery list. */
function afterSend(source, doc, piece, ax) {
  if (source === 'collection_letter') {
    db.prepare("INSERT INTO collection_events (case_id, kind, body, ref_id, user_id) VALUES (?, 'letter', ?, ?, ?)")
      .run(doc.caseId, `${doc.description} mailed by post${piece.mail_type === 'certified' ? ' (certified)' : ''}${piece.expected_on ? `, expected ${piece.expected_on}` : ''}`, piece.source_id, ax?.userId ?? null);
  } else if (source === 'tax1099') {
    require('./tax1099').deliver(doc.filingId, doc.vendorId, { method: 'mail' }, ax);
  }
}

/** Cancels a piece Lob has not printed yet. */
async function cancel(pieceId) {
  const p = getPiece(pieceId);
  if (!p || p.status !== 'sent' || !p.provider_id) throw err(400, 'Only a letter still with the printer can be cancelled.');
  await lob('DELETE', `/letters/${encodeURIComponent(p.provider_id)}`);
  db.prepare("UPDATE mail_pieces SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(p.id);
  return getPiece(p.id);
}

/** Asks Lob where one piece is now. */
async function refresh(pieceId) {
  const p = getPiece(pieceId);
  if (!p || !p.provider_id || FINAL.has(p.status)) return p;
  const r = await lob('GET', `/letters/${encodeURIComponent(p.provider_id)}`);
  let status = p.status;
  let tracking = p.tracking;
  if (r.deleted) status = 'cancelled';
  const events = Array.isArray(r.tracking_events) ? r.tracking_events : [];
  const last = events[events.length - 1];
  if (last && EVENT_STATUS[last.name]) { status = EVENT_STATUS[last.name]; tracking = cut(`${last.name}${last.location ? `, ${last.location}` : ''}`, 120); }
  db.prepare("UPDATE mail_pieces SET status = ?, tracking = ?, expected_on = COALESCE(?, expected_on), checked_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(status, tracking, r.expected_delivery_date || null, p.id);
  return getPiece(p.id);
}

/** Nightly: update pieces still on their way (up to 45 days old). */
async function daily() {
  if (!enabled()) return 'off';
  const open = db.prepare("SELECT id FROM mail_pieces WHERE provider_id IS NOT NULL AND status IN ('sent', 'mailed', 'in_transit') AND created_at >= datetime('now', '-45 days') ORDER BY id").all();
  let ok = 0; let failed = 0;
  for (const { id } of open) {
    try { await refresh(id); ok += 1; } catch { failed += 1; }
  }
  return `${ok} checked${failed ? `, ${failed} failed` : ''}`;
}

function summary() {
  const r = db.prepare(`SELECT
    SUM(CASE WHEN created_at >= datetime('now', '-30 days') AND status NOT IN ('failed', 'cancelled') THEN 1 ELSE 0 END) AS sent30,
    SUM(CASE WHEN status IN ('sent', 'mailed', 'in_transit') THEN 1 ELSE 0 END) AS on_the_way,
    SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) AS returned
    FROM mail_pieces`).get();
  return { sent30: r.sent30 || 0, onTheWay: r.on_the_way || 0, returned: r.returned || 0, test: testMode() };
}

module.exports = {
  adapter, enabled, testMode, MAIL_TYPES, STATUS_LABEL, address, addressProblem, collectionLetter, taxCopy,
  getPiece, piecesFor, live, send, cancel, refresh, daily, summary,
};
