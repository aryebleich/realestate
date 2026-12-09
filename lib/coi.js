'use strict';
// Certificates of insurance (COIs) for commercial tenants and vendors.
//
// Each holder (a commercial lease or a vendor) has coverage requirements: its
// own, or the default for its type. Certificates are checked against them, and
// a holder's status is one of: compliant, expiring (30 days or less), expired,
// deficient (coverage below the requirement), pending (waiting for review),
// date_only (a vendor with an expiry date but no certificate) or missing.
// Residential renters insurance stays in insurance_policies.

const { db } = require('../db');
const R = require('./resources');

const COVERAGES = [
  ['gl_occurrence_cents', 'General liability, each occurrence'],
  ['gl_aggregate_cents', 'General liability, aggregate'],
  ['auto_cents', 'Auto liability'],
  ['umbrella_cents', 'Umbrella / excess liability'],
  ['property_cents', 'Property / contents'],
];
const FLAGS = [
  ['workers_comp', "Workers' compensation"],
  ['additional_insured', 'Owner named as additional insured'],
  ['waiver_of_subrogation', 'Waiver of subrogation'],
];
const STATUS = {
  compliant: { label: 'Compliant', tone: 'good' },
  expiring: { label: 'Expiring soon', tone: 'warn' },
  pending: { label: 'Waiting for review', tone: 'info' },
  date_only: { label: 'No certificate file', tone: 'warn' },
  deficient: { label: 'Coverage too low', tone: 'bad' },
  expired: { label: 'Expired', tone: 'bad' },
  missing: { label: 'Missing', tone: 'bad' },
};
const PROBLEM = ['expired', 'missing', 'deficient'];
const EXPIRING_DAYS = 30;
const COMMERCIAL_TYPES = ['gross', 'modified_gross', 'nnn', 'percentage'];
const TYPES = ['lease', 'vendor'];

const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
const usd0 = (c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format((c || 0) / 100);
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const checkType = (t) => { if (!TYPES.includes(t)) throw bad('Unknown insurance holder.'); return t; };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** Dollars typed in a form ("1,000,000", "$2M", "500k") to cents; blank is null. */
function dollars(v, label) {
  const s = String(v ?? '').trim().replace(/[$,\s]/g, '').toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)([km]?)$/);
  if (!m) throw bad(`${label}: enter an amount in dollars, like 1000000 or 1M.`);
  const n = Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1);
  if (n > 1e10) throw bad(`${label} is too large.`);
  return Math.round(n * 100);
}
const yes = (v) => v === '1' || v === 'on' || v === true || v === 1;

// ---------- Holders ----------

/** A lease or vendor with what the pages need: name, property, contact users. */
function holder(type, id) {
  checkType(type);
  if (type === 'vendor') {
    const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id);
    if (!v) return null;
    return { type, id: v.id, name: v.company_name, sub: v.trade, property_id: null, vendor: v, users: v.user_id ? [v.user_id] : [], href: `/app/vendors/${v.id}/insurance` };
  }
  const l = db.prepare(`SELECT l.*, u.unit_number, u.property_id, p.name AS property_name, p.property_type, p.state
    FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id WHERE l.id = ?`).get(id);
  if (!l) return null;
  const people = db.prepare(`SELECT r.first_name, r.last_name, r.user_id FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
    WHERE lr.lease_id = ? ORDER BY lr.rowid`).all(id);
  const tenant = people.map((r) => `${r.first_name} ${r.last_name}`.trim()).filter(Boolean).join(', ');
  return {
    type, id: l.id, name: tenant || `Unit ${l.unit_number}`, sub: `${l.property_name} · unit ${l.unit_number}`, property_id: l.property_id,
    lease: l, users: people.map((r) => r.user_id).filter(Boolean), href: `/app/leases/${l.id}/insurance`,
  };
}
const isCommercialLease = (l) => l.property_type === 'commercial' || COMMERCIAL_TYPES.includes(l.lease_type);

/** Staff who look after a holder's insurance: admins, plus assigned managers for a lease's property. */
function staffFor(h) {
  const ids = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
  if (h.property_id) ids.push(...db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(h.property_id).map((r) => r.user_id));
  return [...new Set(ids)];
}

// ---------- Access ----------

/** Staff who may edit requirements and review certificates for this holder. */
function canManage(ax, h) {
  if (!ax || !h) return false;
  if (h.type === 'lease') return R.manages(ax, h.property_id, 'leasing');
  const g = R.gate(ax, 'maintenance', 'edit');
  return g.isAdmin || g.roles.has('property_manager');
}
/** Staff with view access to the holder's section. */
function canView(ax, h) {
  if (!ax || !h) return false;
  if (canManage(ax, h)) return true;
  if (h.type === 'lease') return R.manages(R.gate(ax, 'leasing'), h.property_id);
  const g = R.gate(ax, 'maintenance');
  return g.isAdmin || g.roles.has('property_manager');
}
/** The tenant on the lease or the vendor's own account: may send a certificate. */
const isHolder = (ax, h) => Boolean(ax && h && h.users.includes(ax.userId));

// ---------- Requirements ----------

function requirement(type, id) {
  checkType(type);
  const own = db.prepare('SELECT * FROM coi_requirements WHERE holder_type = ? AND holder_id = ?').get(type, id);
  const base = own || db.prepare('SELECT * FROM coi_requirements WHERE holder_type = ? AND holder_id = 0').get(type) || {};
  return { ...base, custom: Boolean(own && id !== 0) };
}

function saveRequirement(type, id, body, userId) {
  checkType(type);
  const vals = COVERAGES.map(([k, label]) => dollars(body[k], label));
  const flags = FLAGS.map(([k]) => (yes(body[k]) ? 1 : 0));
  const notes = String(body.notes || '').trim().slice(0, 1000);
  db.prepare(`INSERT INTO coi_requirements (holder_type, holder_id, ${COVERAGES.map(([k]) => k).join(', ')}, ${FLAGS.map(([k]) => k).join(', ')}, notes, updated_by)
    VALUES (?, ?, ${COVERAGES.map(() => '?').join(', ')}, ${FLAGS.map(() => '?').join(', ')}, ?, ?)
    ON CONFLICT (holder_type, holder_id) DO UPDATE SET ${[...COVERAGES, ...FLAGS].map(([k]) => `${k} = excluded.${k}`).join(', ')},
      notes = excluded.notes, updated_by = excluded.updated_by, updated_at = datetime('now')`).run(type, id, ...vals, ...flags, notes, userId);
}

/** Go back to the default for the holder's type. */
function resetRequirement(type, id) {
  checkType(type);
  if (!id) throw bad('The default cannot be removed.');
  db.prepare('DELETE FROM coi_requirements WHERE holder_type = ? AND holder_id = ?').run(type, id);
}

// ---------- Certificates ----------

/** Where a certificate falls short of a requirement, in plain words. */
function issues(cert, req) {
  const out = [];
  for (const [k, label] of COVERAGES) {
    if (req[k] && (cert[k] || 0) < req[k]) out.push(`${label} is ${cert[k] ? usd0(cert[k]) : 'not shown'}; needs ${usd0(req[k])}`);
  }
  for (const [k, label] of FLAGS) if (req[k] && !cert[k]) out.push(`${label} is not shown`);
  return out;
}

const certificates = (type, id) => db.prepare(`SELECT c.*, a.original_name AS file_name, u.display_name AS reviewer
  FROM insurance_certificates c LEFT JOIN attachments a ON a.id = c.attachment_id LEFT JOIN users u ON u.id = c.reviewed_by
  WHERE c.holder_type = ? AND c.holder_id = ? ORDER BY c.expires_on DESC, c.id DESC`).all(type, id);
const getCertificate = (cid) => db.prepare('SELECT * FROM insurance_certificates WHERE id = ?').get(cid);

/** Keeps the vendor's expiry date (used by vendor matching and insights) in step with accepted certificates. */
function syncVendor(vendorId) {
  const r = db.prepare("SELECT MAX(expires_on) AS e FROM insurance_certificates WHERE holder_type = 'vendor' AND holder_id = ? AND status = 'accepted'").get(vendorId);
  if (r.e) db.prepare('UPDATE vendors SET coi_expires_on = ? WHERE id = ?').run(r.e, vendorId);
}

/**
 * Records a certificate. Staff may accept it at once; one sent by the tenant
 * or vendor waits for review. The file (PDF or image) is stored privately.
 */
function addCertificate({ type, id, body, file = null, userId, accept = false }) {
  checkType(type);
  const insurer = String(body.insurer || '').trim().slice(0, 160);
  if (!insurer) throw bad('Enter the insurance company.');
  const expires = String(body.expires_on || '').trim();
  if (!isDate(expires)) throw bad('Enter the date the policy expires.');
  const effective = String(body.effective_on || '').trim() || null;
  if (effective && !isDate(effective)) throw bad('Enter a valid effective date.');
  if (effective && effective > expires) throw bad('The effective date must be before the expiry date.');
  const brokerEmail = String(body.broker_email || '').trim().slice(0, 200);
  if (brokerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(brokerEmail)) throw bad('Enter a valid broker email, or leave it blank.');
  const vals = COVERAGES.map(([k, label]) => dollars(body[k], label));
  const flags = FLAGS.map(([k]) => (yes(body[k]) ? 1 : 0));
  return insert();
  function insert() {
    let attachmentId = null;
    if (file) attachmentId = require('./ai-tools').saveAttachment({ entityType: `coi_${type}`, entityId: id, file, userId, title: `Certificate of insurance · ${insurer}` });
    const status = accept ? 'accepted' : 'pending';
    const cid = db.prepare(`INSERT INTO insurance_certificates (holder_type, holder_id, insurer, policy_number, broker, broker_email, effective_on, expires_on,
      ${COVERAGES.map(([k]) => k).join(', ')}, ${FLAGS.map(([k]) => k).join(', ')}, attachment_id, status, reviewed_by, reviewed_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${COVERAGES.map(() => '?').join(', ')}, ${FLAGS.map(() => '?').join(', ')}, ?, ?, ?, ${accept ? "datetime('now')" : 'NULL'}, ?) RETURNING id`)
      .get(type, id, insurer, String(body.policy_number || '').trim().slice(0, 80), String(body.broker || '').trim().slice(0, 160), brokerEmail,
        effective, expires, ...vals, ...flags, attachmentId, status, accept ? userId : null, userId).id;
    if (accept && type === 'vendor') syncVendor(id);
    return cid;
  }
}

/** Accept or reject a certificate waiting for review (or change an earlier decision). */
function review(cid, decision, note, userId) {
  const c = getCertificate(cid);
  if (!c) throw bad('Certificate not found.');
  if (!['accepted', 'rejected'].includes(decision)) throw bad('Choose accept or reject.');
  const text = String(note || '').trim().slice(0, 500);
  if (decision === 'rejected' && !text) throw bad('Say why the certificate is rejected, so the sender can fix it.');
  db.prepare("UPDATE insurance_certificates SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(decision, text, userId, cid);
  if (c.holder_type === 'vendor') syncVendor(c.holder_id);
  const h = holder(c.holder_type, c.holder_id);
  if (h && decision === 'rejected') {
    const notify = require('./notify');
    for (const uid of h.users) {
      notify.notify(uid, { kind: 'coi_rejected', title: 'Your certificate of insurance needs changes', body: text, link: h.href, dedupeKey: `coi-rejected:${cid}`, email: true });
    }
  }
  return c;
}

// ---------- Status ----------

/** A holder's compliance as of a date, from preloaded certificates when given. */
function status(h, { on = today(), certs = null, req = null } = {}) {
  const list = certs || certificates(h.type, h.id);
  const need = req || requirement(h.type, h.id);
  const accepted = list.filter((c) => c.status === 'accepted').sort((a, b) => (a.expires_on < b.expires_on ? 1 : a.expires_on > b.expires_on ? -1 : b.id - a.id));
  const pending = list.filter((c) => c.status === 'pending');
  const current = accepted[0] || null;
  const out = (key, extra = {}) => ({ key, ...STATUS[key], current, pending: pending.length, issues: [], expires_on: current?.expires_on || null, days_left: current ? daysBetween(on, current.expires_on) : null, ...extra });
  if (!current) {
    if (pending.length) return out('pending');
    const legacy = h.type === 'vendor' ? h.vendor?.coi_expires_on : null;
    if (legacy) {
      const left = daysBetween(on, legacy);
      return out(left < 0 ? 'expired' : 'date_only', { expires_on: legacy, days_left: left });
    }
    return out('missing');
  }
  const left = daysBetween(on, current.expires_on);
  if (left < 0) return out(pending.length ? 'pending' : 'expired');
  const gaps = issues(current, need);
  if (gaps.length) return out('deficient', { issues: gaps });
  return out(left <= EXPIRING_DAYS ? 'expiring' : 'compliant');
}

/** Every holder this person may see: commercial leases they look after and, for maintenance staff, vendors. */
function register(ax, { type = '', state = '', q = '', on = today() } = {}) {
  const rows = [];
  const allCerts = db.prepare("SELECT * FROM insurance_certificates WHERE status IN ('accepted', 'pending')").all();
  const byHolder = new Map();
  for (const c of allCerts) {
    const k = `${c.holder_type}:${c.holder_id}`;
    if (!byHolder.has(k)) byHolder.set(k, []);
    byHolder.get(k).push(c);
  }
  const reqs = new Map(db.prepare('SELECT * FROM coi_requirements').all().map((r) => [`${r.holder_type}:${r.holder_id}`, r]));
  const reqFor = (t, id) => reqs.get(`${t}:${id}`) || reqs.get(`${t}:0`) || {};
  const needle = String(q || '').trim().toLowerCase().slice(0, 80);

  if (type !== 'vendor' && ax) {
    const leases = db.prepare(`SELECT l.id, l.lease_type, l.status, u.unit_number, u.property_id, p.name AS property_name, p.property_type,
        (SELECT group_concat(trim(r.first_name || ' ' || r.last_name), ', ') FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id) AS tenant
      FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
      WHERE l.status IN ('active', 'notice', 'pending_signature')`).all().filter(isCommercialLease);
    const leasingAx = R.gate(ax, 'leasing');
    const allowed = new Set(leasingAx.isAdmin ? leases.map((l) => l.property_id)
      : leasingAx.roles.has('property_manager') ? db.prepare('SELECT property_id FROM property_staff WHERE user_id = ?').all(ax.userId).map((r) => r.property_id) : []);
    for (const l of leases) {
      if (!allowed.has(l.property_id)) continue;
      const h = { type: 'lease', id: l.id, name: l.tenant || `Unit ${l.unit_number}`, sub: `${l.property_name} · unit ${l.unit_number}`, property_id: l.property_id, users: [], href: `/app/leases/${l.id}/insurance` };
      rows.push({ ...h, s: status(h, { on, certs: byHolder.get(`lease:${l.id}`) || [], req: reqFor('lease', l.id) }) });
    }
  }
  if (type !== 'lease' && ax) {
    const g = R.gate(ax, 'maintenance');
    if (g.isAdmin || g.roles.has('property_manager')) {
      for (const v of db.prepare('SELECT * FROM vendors ORDER BY company_name').all()) {
        const h = { type: 'vendor', id: v.id, name: v.company_name, sub: v.trade, property_id: null, vendor: v, users: [], href: `/app/vendors/${v.id}/insurance` };
        rows.push({ ...h, s: status(h, { on, certs: byHolder.get(`vendor:${v.id}`) || [], req: reqFor('vendor', v.id) }) });
      }
    }
  }
  const counts = Object.fromEntries(Object.keys(STATUS).map((k) => [k, 0]));
  for (const r of rows) counts[r.s.key]++;
  const order = ['expired', 'missing', 'deficient', 'expiring', 'date_only', 'pending', 'compliant'];
  const shown = rows
    .filter((r) => !state || r.s.key === state || (state === 'problem' && PROBLEM.includes(r.s.key)))
    .filter((r) => !needle || `${r.name} ${r.sub}`.toLowerCase().includes(needle))
    .sort((a, b) => order.indexOf(a.s.key) - order.indexOf(b.s.key) || (a.s.days_left ?? 1e9) - (b.s.days_left ?? 1e9) || a.name.localeCompare(b.name));
  return { rows: shown, total: rows.length, counts, problems: rows.filter((r) => PROBLEM.includes(r.s.key)).length };
}

/**
 * Daily: warns staff, and asks the tenant or vendor for a new certificate,
 * 30 and 7 days before a certificate expires and once it has expired.
 * Each warning is sent once per certificate and step.
 */
function remind({ on = today() } = {}) {
  const notify = require('./notify');
  const sysAx = { isAdmin: true, roles: new Set(), userId: 0, staff: null, has: () => true, level: () => 'edit' };
  let sent = 0;
  for (const r of register(sysAx, { on }).rows) {
    const { key, days_left: left, expires_on: exp } = r.s;
    if (!['expiring', 'expired', 'date_only'].includes(key) || left === null || left > EXPIRING_DAYS) continue;
    const step = left < 0 ? 'expired' : left <= 7 ? '7' : '30';
    if (step === 'expired' && left < -60) continue; // no new warnings for long-dead records
    const h = holder(r.type, r.id);
    const when = left < 0 ? `expired on ${exp}` : left === 0 ? 'expires today' : `expires in ${left} day${left === 1 ? '' : 's'} (${exp})`;
    for (const uid of staffFor(h)) {
      if (notify.notify(uid, { kind: 'coi_expiring', title: `Insurance ${when}: ${h.name}`, body: `${h.sub}. Ask for a new certificate of insurance.`, link: h.href, dedupeKey: `coi:${r.type}:${r.id}:${exp}:${step}` })) sent++;
    }
    for (const uid of h.users) {
      if (notify.notify(uid, { kind: 'coi_request', title: `Your certificate of insurance ${when}`, body: 'Please send a current certificate of insurance. You can upload it on the page linked here.', link: h.href, dedupeKey: `coi-holder:${r.type}:${r.id}:${exp}:${step}`, email: true })) sent++;
    }
  }
  return sent;
}

module.exports = {
  COVERAGES, FLAGS, STATUS, PROBLEM, EXPIRING_DAYS, TYPES,
  dollars, holder, isCommercialLease, canManage, canView, isHolder,
  requirement, saveRequirement, resetRequirement, issues, certificates, getCertificate, addCertificate, review, syncVendor,
  status, register, remind, usd0,
};
