'use strict';
// Document AI (only when AI is set up): invoice extraction into a draft bill,
// lease abstraction for review, and drafting resident messages. Results are
// drafts a person checks; nothing is posted or sent automatically.
// Files are kept as attachments (DATA_DIR/attachments), never in logs.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../db');
const { db } = store;
const ai = require('./ai');

const ATTACH_DIR = path.join(store.dataDir || path.dirname(store.UPLOAD_DIR), 'attachments');
fs.mkdirSync(ATTACH_DIR, { recursive: true });
const ALLOWED = /^(application\/pdf|image\/(png|jpeg|webp|gif)|text\/plain)$/;

function saveAttachment({ entityType, entityId, file, userId, title = '', visibility = 'internal' }) {
  if (!file || !ALLOWED.test(file.mimetype)) throw Object.assign(new Error('Upload a PDF, image (PNG, JPG, WebP) or text file.'), { status: 400 });
  const name = `${crypto.randomUUID()}${path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6)}`;
  fs.writeFileSync(path.join(ATTACH_DIR, name), file.buffer, { mode: 0o600 });
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  return db.prepare(`INSERT INTO attachments (entity_type, entity_id, title, visibility, storage_name, original_name, mime_type, size_bytes, sha256, uploaded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(entityType, entityId, String(title).slice(0, 200), visibility, name,
    String(file.originalname || 'file').slice(0, 200), file.mimetype, file.size, sha, userId).id;
}
const attachmentPath = (a) => path.join(ATTACH_DIR, path.basename(a.storage_name));
const attachmentsFor = (type, id) => db.prepare('SELECT * FROM attachments WHERE entity_type = ? AND entity_id = ? ORDER BY id DESC').all(type, id);

const INVOICE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['vendor_name', 'invoice_number', 'invoice_date', 'due_date', 'total', 'description', 'line_items', 'category'],
  properties: {
    vendor_name: { type: 'string' }, invoice_number: { type: 'string' },
    invoice_date: { type: 'string', description: 'YYYY-MM-DD or empty' }, due_date: { type: 'string', description: 'YYYY-MM-DD or empty' },
    total: { type: 'number', description: 'Amount due in dollars' }, description: { type: 'string' },
    line_items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['description', 'amount'], properties: { description: { type: 'string' }, amount: { type: 'number' } } } },
    category: { type: 'string', enum: ['repairs', 'turnover', 'utilities', 'insurance', 'taxes', 'grounds', 'marketing', 'professional', 'capex', 'other_expense'] },
  },
};

/** Reads a vendor invoice and creates a DRAFT bill for review. */
async function extractInvoice({ file, propertyId, ax }) {
  const out = await ai.json({
    feature: 'invoice_extraction', userId: ax.userId, schema: INVOICE_SCHEMA, effort: 'medium', maxTokens: 4000,
    system: 'Extract the fields of a vendor invoice for accounts payable. Copy numbers exactly; do not guess. Use empty strings for missing text and 0 for a missing total. Pick the expense category that fits best.',
    content: [ai.fileBlock(file.buffer, file.mimetype), { type: 'text', text: 'Extract this invoice.' }],
  });
  const vendor = out.vendor_name ? db.prepare('SELECT id FROM vendors WHERE lower(company_name) = lower(?)').get(out.vendor_name.trim()) : null;
  const account = db.prepare('SELECT id FROM gl_accounts WHERE system_key = ?').get(out.category) || db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'other_expense'").get();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(out.invoice_date) ? out.invoice_date : new Date().toISOString().slice(0, 10);
  const due = /^\d{4}-\d{2}-\d{2}$/.test(out.due_date) && out.due_date >= date ? out.due_date : null;
  const cents = Math.round(Number(out.total) * 100);
  if (!(cents > 0)) throw Object.assign(new Error('No total was found on this invoice. Enter the bill by hand.'), { status: 422 });
  const desc = [out.description, ...out.line_items.slice(0, 5).map((l) => `${l.description} $${Number(l.amount).toFixed(2)}`)].filter(Boolean).join('; ').slice(0, 500);
  const { id } = db.prepare(`INSERT INTO bills (property_id, vendor_id, account_id, invoice_number, bill_date, due_date, amount_cents, description, source, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ai_extract', ?) RETURNING id`).get(propertyId, vendor?.id ?? null, account.id, String(out.invoice_number).slice(0, 60), date, due, cents, desc, ax.userId);
  const att = saveAttachment({ entityType: 'bill', entityId: id, file, userId: ax.userId, title: 'Invoice' });
  db.prepare('UPDATE bills SET attachment_id = ? WHERE id = ?').run(att, id);
  return { billId: id, extracted: out, vendorMatched: Boolean(vendor) };
}

const ABSTRACT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['parties', 'premises', 'start_date', 'end_date', 'monthly_rent', 'security_deposit', 'rent_due_day', 'late_fee', 'renewal_terms', 'notice_to_vacate', 'pets', 'utilities_tenant_pays', 'maintenance_responsibilities', 'early_termination', 'unusual_clauses'],
  properties: {
    parties: { type: 'array', items: { type: 'string' } }, premises: { type: 'string' },
    start_date: { type: 'string' }, end_date: { type: 'string' }, monthly_rent: { type: 'number' }, security_deposit: { type: 'number' }, rent_due_day: { type: 'integer' },
    late_fee: { type: 'string' }, renewal_terms: { type: 'string' }, notice_to_vacate: { type: 'string' }, pets: { type: 'string' },
    utilities_tenant_pays: { type: 'array', items: { type: 'string' } }, maintenance_responsibilities: { type: 'string' }, early_termination: { type: 'string' },
    unusual_clauses: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['clause', 'why'], properties: { clause: { type: 'string' }, why: { type: 'string' } } } },
  },
};

/** Summarises a signed lease document into key terms for a person to review. */
async function abstractLease({ file, leaseId, ax }) {
  const out = await ai.json({
    feature: 'lease_abstraction', userId: ax.userId, schema: ABSTRACT_SCHEMA, effort: 'high', maxTokens: 8000,
    system: 'Abstract a residential lease for a property manager. Report only what the document says, quoting dates as YYYY-MM-DD and money in dollars (0 if absent); write "not stated" for missing terms. In unusual_clauses list terms that are non-standard or that may be unenforceable in many US states (for example waivers of habitability, excessive fees, waivers of notice); this is not legal advice.',
    content: [ai.fileBlock(file.buffer, file.mimetype), { type: 'text', text: 'Abstract this lease.' }],
  });
  const att = saveAttachment({ entityType: 'lease', entityId: leaseId, file, userId: ax.userId, title: 'Lease document' });
  const lease = db.prepare('SELECT * FROM leases WHERE id = ?').get(leaseId);
  const differences = [];
  if (lease) {
    if (out.monthly_rent && Math.round(out.monthly_rent * 100) !== lease.rent_cents) differences.push(`Rent in the document ($${out.monthly_rent}) differs from the record ($${(lease.rent_cents / 100).toFixed(2)}).`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(out.start_date) && out.start_date !== lease.start_date) differences.push(`Start date ${out.start_date} differs from the record (${lease.start_date}).`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(out.end_date) && out.end_date !== (lease.end_date || '')) differences.push(`End date ${out.end_date} differs from the record (${lease.end_date || 'none'}).`);
    if (out.security_deposit && Math.round(out.security_deposit * 100) !== lease.deposit_cents) differences.push(`Deposit $${out.security_deposit} differs from the record ($${(lease.deposit_cents / 100).toFixed(2)}).`);
  }
  const data = { ...out, differences };
  const { id } = db.prepare("INSERT INTO lease_abstracts (lease_id, attachment_id, data_json, method, created_by) VALUES (?, ?, ?, 'ai', ?) RETURNING id").get(leaseId, att, JSON.stringify(data), ax.userId);
  return { id, data };
}
const abstractsFor = (leaseId) => db.prepare('SELECT * FROM lease_abstracts WHERE lease_id = ? ORDER BY id DESC').all(leaseId).map((a) => ({ ...a, data: JSON.parse(a.data_json) }));

/** Templates used without AI (and as the AI's starting point). */
const MESSAGE_TEMPLATES = {
  rent_reminder: (c) => `Hi ${c.first_name},\n\nThis is a friendly reminder that your rent of ${c.rent} is due on the ${c.due_day}. You can pay online in the resident portal.\n\nThank you,\n${c.sender}`,
  past_due: (c) => `Hi ${c.first_name},\n\nOur records show a balance of ${c.balance} on your account. If you've already paid, thank you, and please disregard this note. If you need to set up a payment plan, just reply and we'll work something out.\n\nThank you,\n${c.sender}`,
  renewal_offer: (c) => `Hi ${c.first_name},\n\nYour lease ends on ${c.end_date}. We'd love for you to stay, and we'd like to talk about renewing. Reply to this message and we'll send the details.\n\nThank you,\n${c.sender}`,
  maintenance_update: (c) => `Hi ${c.first_name},\n\nAn update on your maintenance request: our team is on it and will be in touch to confirm a time.\n\nThank you,\n${c.sender}`,
  welcome: (c) => `Hi ${c.first_name},\n\nWelcome home! Your resident portal is where you can pay rent, request repairs and message us.\n\nWe're glad you're here,\n${c.sender}`,
};

function messageContext(leaseId, senderName) {
  const accounting = require('./accounting');
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const l = db.prepare('SELECT * FROM leases WHERE id = ?').get(leaseId);
  const r = db.prepare("SELECT r.* FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = ? ORDER BY lr.role = 'primary' DESC LIMIT 1").get(leaseId);
  return { first_name: r?.first_name || 'there', rent: usd.format((l?.rent_cents || 0) / 100), due_day: ordinal(l?.rent_due_day || 1), balance: usd.format(accounting.leaseBalance(leaseId) / 100), end_date: l?.end_date || 'soon', sender: senderName, user_id: r?.user_id };
}
const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) || n % 10 > 3 ? 0 : n % 10]}`;

async function draftMessage({ leaseId, purpose, notes = '', ax, senderName }) {
  const ctx = messageContext(leaseId, senderName);
  const base = (MESSAGE_TEMPLATES[purpose] || MESSAGE_TEMPLATES.maintenance_update)(ctx);
  if (!ai.enabled()) return { text: base, method: 'template', residentUserId: ctx.user_id };
  const text = await ai.text({
    feature: 'message_draft', userId: ax.userId, effort: 'low', maxTokens: 1500,
    system: 'Rewrite a property manager\'s message to a resident so it is warm, clear and short (under 120 words), keeping every fact (amounts, dates) exactly. Personalise using the notes if given. No threats, no legal conclusions, no mention of protected characteristics. Return only the message text.',
    content: `Draft:\n${base}\n\nNotes from the manager: ${String(notes).slice(0, 1000) || '(none)'}`,
  });
  return { text: text || base, method: 'ai', residentUserId: ctx.user_id };
}

module.exports = { saveAttachment, attachmentPath, attachmentsFor, extractInvoice, abstractLease, abstractsFor, draftMessage, MESSAGE_TEMPLATES, ATTACH_DIR };
