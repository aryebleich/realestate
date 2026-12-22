'use strict';
// Maintenance intelligence: work-order triage (rules, plus AI when enabled),
// preventive-maintenance scheduling, inspection checklists, the make-ready
// board, equipment risk, repeat repairs and vendor bid comparison.
// Every suggestion is shown to staff to accept or dismiss; nothing is
// dispatched automatically.

const { db } = require('../db');
const ai = require('./ai');

// ---------------------------------------------------------------------------
// Triage
// ---------------------------------------------------------------------------
const KEYWORDS = [
  // [regex, category, priority, reason]
  [/\b(gas (leak|smell)|smell(s)? (of )?gas|carbon monoxide|co alarm)\b/i, 'general', 'emergency', 'possible gas or CO hazard: tell the resident to leave and call the gas company / 911'],
  [/\b(fire|smoke|sparking|sparks|burning smell)\b/i, 'electrical', 'emergency', 'fire or electrical hazard'],
  [/\b(flood(ing)?|burst|water (pouring|everywhere)|sewage|overflow(ing)?)\b/i, 'plumbing', 'emergency', 'active water damage'],
  [/\b(no heat|heater (not|isn'?t) working|furnace)\b/i, 'hvac', 'high', 'no heat'],
  [/\b(no (a\/?c|air|cooling)|ac (not|isn'?t) working|air condition)/i, 'hvac', 'high', 'no cooling'],
  [/\b(locked out|lock(s)? broken|door won'?t (lock|close)|break-?in)\b/i, 'locksmith', 'high', 'security of the unit'],
  [/\b(no (hot )?water|water heater)\b/i, 'plumbing', 'high', 'no hot water'],
  [/\b(leak(ing)?|drip(ping)?|clog(ged)?|toilet|faucet|drain|pipe)\b/i, 'plumbing', 'normal', 'plumbing keywords'],
  [/\b(outlet|breaker|light(s)?|switch|power|electric)\b/i, 'electrical', 'normal', 'electrical keywords'],
  [/\b(fridge|refrigerator|dishwasher|oven|stove|washer|dryer|microwave|disposal)\b/i, 'appliance', 'normal', 'appliance keywords'],
  [/\b(roach|cockroach|mice|mouse|rat(s)?|bed ?bugs?|ants|pest)\b/i, 'pest', 'normal', 'pest keywords'],
  [/\b(roof|ceiling stain|shingle)\b/i, 'roofing', 'normal', 'roof keywords'],
  [/\b(paint|wall|drywall|scuff)\b/i, 'painting', 'low', 'cosmetic'],
  [/\b(lawn|tree|landscap|sprinkler|yard)\b/i, 'landscaping', 'low', 'grounds'],
];
const PRIORITY_RANK = { low: 0, normal: 1, high: 2, emergency: 3 };

/** Best vendor for a trade: active insurance, most jobs completed at this property, fewest open jobs. */
function suggestVendor(category, propertyId) {
  return db.prepare(`SELECT v.id, v.company_name,
      (SELECT COUNT(*) FROM work_orders w WHERE w.vendor_id = v.id AND w.status = 'completed' AND w.property_id = ?) AS done_here,
      (SELECT COUNT(*) FROM work_orders w WHERE w.vendor_id = v.id AND w.status NOT IN ('completed', 'cancelled')) AS open_jobs
    FROM vendors v WHERE v.trade IN (?, 'general') AND (v.coi_expires_on IS NULL OR v.coi_expires_on >= date('now'))
    ORDER BY (v.trade = ?) DESC, done_here DESC, open_jobs ASC, v.id LIMIT 1`).get(propertyId, category, category) || null;
}

function classify(text) {
  let category = null, priority = 'normal';
  const reasons = [];
  for (const [re, cat, pri, why] of KEYWORDS) {
    if (!re.test(text)) continue;
    if (!category) category = cat;
    if (PRIORITY_RANK[pri] > PRIORITY_RANK[priority]) priority = pri;
    reasons.push(why);
  }
  return { category: category || 'general', priority, reasons, confidence: reasons.length ? Math.min(0.5 + reasons.length * 0.15, 0.9) : 0.2 };
}

function saveTriage(woId, t, method) {
  db.prepare(`INSERT INTO work_order_triage (work_order_id, category, priority, vendor_id, confidence, reasons_json, method)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (work_order_id) DO UPDATE SET category = excluded.category, priority = excluded.priority,
    vendor_id = excluded.vendor_id, confidence = excluded.confidence, reasons_json = excluded.reasons_json, method = excluded.method, decision = 'pending'`)
    .run(woId, t.category, t.priority, t.vendor_id ?? null, t.confidence, JSON.stringify(t.reasons), method);
}

/** Rule-based triage, run on every new work order. */
function triageRules(wo) {
  const t = classify(`${wo.title} ${wo.description || ''}`);
  t.vendor_id = suggestVendor(t.category, wo.property_id)?.id ?? null;
  saveTriage(wo.id, t, 'rules');
  return t;
}

const TRIAGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['category', 'priority', 'reasons', 'safety_note'],
  properties: {
    category: { type: 'string', enum: ['general', 'plumbing', 'electrical', 'hvac', 'appliance', 'roofing', 'landscaping', 'cleaning', 'pest', 'painting', 'locksmith', 'other'] },
    priority: { type: 'string', enum: ['low', 'normal', 'high', 'emergency'] },
    reasons: { type: 'array', items: { type: 'string' } },
    safety_note: { type: 'string' },
  },
};

/** AI triage (only when AI is set up). Staff still decide. */
async function triageAi(woId, userId) {
  const wo = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(woId);
  const out = await ai.json({
    feature: 'work_order_triage', userId, schema: TRIAGE_SCHEMA, effort: 'low', maxTokens: 2000,
    system: 'You triage residential maintenance requests for a property manager. Pick the trade category and urgency. Emergency means risk to life or rapidly growing property damage (gas, fire, flooding, no heat in freezing weather). Give short reasons. safety_note: an instruction for the resident if there is a hazard, else empty. A human reviews your answer.',
    content: `Title: ${wo.title}\nDescription: ${wo.description || '(none)'}`,
  });
  const t = { category: out.category, priority: out.priority, reasons: [...out.reasons, ...(out.safety_note ? [`Safety: ${out.safety_note}`] : [])], confidence: 0.8 };
  t.vendor_id = suggestVendor(t.category, wo.property_id)?.id ?? null;
  saveTriage(woId, t, 'ai');
  return t;
}

function triageQueue(propertyIds) {
  if (!propertyIds.length) return [];
  return db.prepare(`SELECT t.*, w.title, w.description, w.priority AS current_priority, w.category AS current_category, w.vendor_id AS current_vendor, w.property_id,
      p.name AS property_name, v.company_name AS vendor_name
    FROM work_order_triage t JOIN work_orders w ON w.id = t.work_order_id JOIN properties p ON p.id = w.property_id LEFT JOIN vendors v ON v.id = t.vendor_id
    WHERE t.decision = 'pending' AND w.status NOT IN ('completed', 'cancelled') AND w.property_id IN (${propertyIds.map(() => '?').join(',')})
    ORDER BY CASE t.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.created_at`).all(...propertyIds)
    .map((r) => ({ ...r, reasons: JSON.parse(r.reasons_json) }));
}

// ---------------------------------------------------------------------------
// Preventive maintenance
// ---------------------------------------------------------------------------
/** Creates work orders for PM schedules coming due and moves each schedule on. */
function runPm({ on = new Date().toISOString().slice(0, 10) } = {}) {
  const due = db.prepare("SELECT * FROM pm_schedules WHERE active = 1 AND date(next_due_on, '-' || lead_days || ' days') <= ?").all(on);
  let created = 0;
  for (const s of due) {
    db.exec('SAVEPOINT pm');
    try {
      const { id } = db.prepare(`INSERT INTO work_orders (property_id, unit_id, vendor_id, title, description, category, priority, status, due_by, asset_id, source, created_by)
        VALUES (?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?, 'pm', ?) RETURNING id`)
        .get(s.property_id, s.unit_id, s.vendor_id, `PM: ${s.title}`, s.description, s.category, s.vendor_id ? 'assigned' : 'new', s.next_due_on, s.asset_id, s.created_by);
      const next = new Date(Date.parse(`${s.next_due_on}T00:00:00Z`) + s.interval_days * 86400000).toISOString().slice(0, 10);
      require('./sla').restamp(id);
      db.prepare("UPDATE pm_schedules SET next_due_on = ?, updated_at = datetime('now') WHERE id = ?").run(next, s.id);
      db.exec('RELEASE pm');
      created++;
    } catch (e) {
      db.exec('ROLLBACK TO pm'); db.exec('RELEASE pm');
      throw e;
    }
  }
  return created;
}

// ---------------------------------------------------------------------------
// Inspections
// ---------------------------------------------------------------------------
const CHECKLIST = {
  Entry: ['Door and locks', 'Smoke detector', 'Walls and flooring'],
  Kitchen: ['Appliances', 'Sink and faucet', 'Cabinets and counters', 'Floors'],
  Bathroom: ['Toilet', 'Shower / tub', 'Sink and faucet', 'Ventilation fan'],
  Bedrooms: ['Walls and ceiling', 'Windows and screens', 'Closets', 'Flooring'],
  Living: ['Walls and ceiling', 'Windows', 'Lighting and outlets', 'Flooring'],
  Systems: ['Heating', 'Cooling', 'Water heater', 'CO detector'],
};
function seedChecklist(inspectionId) {
  const ins = db.prepare('INSERT INTO inspection_items (inspection_id, area, item, position) VALUES (?, ?, ?, ?)');
  let pos = 0;
  for (const [area, items] of Object.entries(CHECKLIST)) for (const item of items) ins.run(inspectionId, area, item, pos++);
}
const inspectionItems = (id) => db.prepare('SELECT * FROM inspection_items WHERE inspection_id = ? ORDER BY position, id').all(id);

/** Saves conditions; items marked poor or damaged can open a work order. */
function saveInspection(inspectionId, items, { createWorkOrders = false, userId = null } = {}) {
  const insp = db.prepare('SELECT * FROM inspections WHERE id = ?').get(inspectionId);
  let opened = 0;
  const upd = db.prepare('UPDATE inspection_items SET condition = ?, notes = ? WHERE id = ? AND inspection_id = ?');
  for (const it of items) {
    if (!['good', 'fair', 'poor', 'damaged', 'na'].includes(it.condition)) continue;
    upd.run(it.condition, String(it.notes || '').slice(0, 1000), it.id, inspectionId);
  }
  if (createWorkOrders) {
    for (const it of inspectionItems(inspectionId).filter((x) => ['poor', 'damaged'].includes(x.condition) && !x.work_order_id)) {
      const cat = classify(`${it.area} ${it.item} ${it.notes}`).category;
      const { id } = db.prepare(`INSERT INTO work_orders (property_id, unit_id, title, description, category, priority, source, created_by)
        VALUES (?, ?, ?, ?, ?, ?, 'inspection', ?) RETURNING id`)
        .get(insp.property_id, insp.unit_id, `${it.area}: ${it.item} (${it.condition})`, `${it.notes || ''}\nFrom inspection #${insp.id}`.trim(), cat, it.condition === 'damaged' ? 'high' : 'normal', userId);
      require('./sla').restamp(id);
      db.prepare('UPDATE inspection_items SET work_order_id = ? WHERE id = ?').run(id, it.id);
      opened++;
    }
  }
  return opened;
}

// ---------------------------------------------------------------------------
// Make-ready board
// ---------------------------------------------------------------------------
const DEFAULT_TURN = ['Move-out inspection', 'Repairs', 'Paint touch-up', 'Deep clean', 'Carpet / floors', 'Final walk-through'];

function makeReadyBoard(propertyIds) {
  if (!propertyIds.length) return [];
  const ph = propertyIds.map(() => '?').join(',');
  const units = db.prepare(`SELECT u.*, p.name AS property_name,
      (SELECT MIN(start_date) FROM leases l WHERE l.unit_id = u.id AND l.status IN ('draft', 'pending_signature') AND l.start_date >= date('now')) AS next_move_in,
      (SELECT MAX(end_date) FROM leases l WHERE l.unit_id = u.id AND l.status IN ('notice', 'ended')) AS move_out
    FROM units u JOIN properties p ON p.id = u.property_id
    WHERE u.property_id IN (${ph}) AND (u.status IN ('make_ready', 'notice', 'vacant') OR EXISTS (SELECT 1 FROM turn_tasks t WHERE t.unit_id = u.id AND t.status != 'done'))
    ORDER BY COALESCE(next_move_in, '9999'), p.name, u.unit_number`).all(...propertyIds);
  const tasks = db.prepare('SELECT t.*, v.company_name FROM turn_tasks t LEFT JOIN vendors v ON v.id = t.vendor_id WHERE t.unit_id = ? ORDER BY t.id');
  return units.map((u) => {
    const ts = tasks.all(u.id);
    const done = ts.filter((t) => t.status === 'done').length;
    return { ...u, tasks: ts, pct: ts.length ? Math.round((done / ts.length) * 100) : 0, late: ts.some((t) => t.status !== 'done' && t.due_on && t.due_on < new Date().toISOString().slice(0, 10)), vacancy: vacancyCost(u) };
  });
}

/**
 * What an empty unit costs: rent lost since the last tenant moved out, and per
 * day from now on. Daily rent is the market rent (or the last lease's rent)
 * times 12 / 365. Units still occupied (notice) or never leased have no count.
 */
function vacancyCost(u, on = new Date().toISOString().slice(0, 10)) {
  if (!['vacant', 'make_ready'].includes(u.status)) return null;
  const last = db.prepare("SELECT end_date, rent_cents FROM leases WHERE unit_id = ? AND status IN ('ended', 'notice', 'active') AND end_date IS NOT NULL AND end_date < ? ORDER BY end_date DESC LIMIT 1").get(u.id, on);
  const monthly = u.market_rent_cents || last?.rent_cents || 0;
  if (!last || !monthly) return null;
  const from = new Date(`${last.end_date}T00:00:00Z`); from.setUTCDate(from.getUTCDate() + 1);
  const days = Math.max(0, Math.round((new Date(`${on}T00:00:00Z`) - from) / 864e5));
  const daily = Math.round((monthly * 12) / 365);
  return { since: from.toISOString().slice(0, 10), days, daily_cents: daily, lost_cents: days * daily };
}

/** Totals for empty units at these properties: units counted, rent lost so far, and cost per day. */
function vacancySummary(propertyIds) {
  if (!propertyIds.length) return { units: 0, lost_cents: 0, daily_cents: 0 };
  const ph = propertyIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM units WHERE property_id IN (${ph}) AND status IN ('vacant', 'make_ready')`).all(...propertyIds).map((u) => vacancyCost(u)).filter(Boolean);
  return { units: rows.length, lost_cents: rows.reduce((s, r) => s + r.lost_cents, 0), daily_cents: rows.reduce((s, r) => s + r.daily_cents, 0) };
}

function startTurn(unitId, userId, dueOn = null) {
  const u = db.prepare('SELECT * FROM units WHERE id = ?').get(unitId);
  if (db.prepare("SELECT 1 FROM turn_tasks WHERE unit_id = ? AND status != 'done'").get(unitId)) return 0;
  const ins = db.prepare('INSERT INTO turn_tasks (property_id, unit_id, title, due_on, created_by) VALUES (?, ?, ?, ?, ?)');
  for (const t of DEFAULT_TURN) ins.run(u.property_id, unitId, t, dueOn, userId);
  db.prepare("UPDATE units SET status = 'make_ready', updated_at = datetime('now') WHERE id = ? AND status IN ('vacant', 'notice')").run(unitId);
  return DEFAULT_TURN.length;
}

// ---------------------------------------------------------------------------
// Equipment risk (predictive maintenance) and repeat repairs
// ---------------------------------------------------------------------------
/**
 * A transparent score from 0 to 100: share of expected life used, time since
 * the last service, and repairs in the last 12 months on the asset or its
 * unit's matching trade. Explained factor by factor.
 */
function assetRisk(propertyIds) {
  if (!propertyIds.length) return [];
  const kindTrade = { hvac: 'hvac', water_heater: 'plumbing', boiler: 'hvac', plumbing: 'plumbing', electrical: 'electrical', appliance: 'appliance', roof: 'roofing' };
  const rows = db.prepare(`SELECT a.*, p.name AS property_name, u.unit_number FROM assets a JOIN properties p ON p.id = a.property_id LEFT JOIN units u ON u.id = a.unit_id
    WHERE a.property_id IN (${propertyIds.map(() => '?').join(',')})`).all(...propertyIds);
  const now = Date.now();
  return rows.map((a) => {
    const factors = [];
    let score = 0;
    if (a.installed_on && a.expected_life_years) {
      const used = (now - Date.parse(a.installed_on)) / (365.25 * 86400000) / a.expected_life_years;
      const pts = Math.min(50, Math.round(used * 50));
      score += pts;
      factors.push(`${Math.round(used * 100)}% of expected life used (+${pts})`);
    }
    const lastService = a.last_service_on || a.installed_on;
    if (lastService) {
      const months = (now - Date.parse(lastService)) / (30.44 * 86400000);
      const pts = months > 12 ? Math.min(20, Math.round((months - 12) * 1.5)) : 0;
      if (pts) factors.push(`${Math.round(months)} months since service (+${pts})`);
      score += pts;
    } else { score += 10; factors.push('no service date recorded (+10)'); }
    const repairs = db.prepare(`SELECT COUNT(*) AS n FROM work_orders WHERE created_at >= datetime('now', '-365 days') AND (asset_id = ?
      OR (? IS NOT NULL AND unit_id = ? AND category = ?))`).get(a.id, a.unit_id, a.unit_id, kindTrade[a.kind] || '__').n;
    if (repairs) { const pts = Math.min(30, repairs * 10); score += pts; factors.push(`${repairs} repair(s) in 12 months (+${pts})`); }
    return { ...a, score: Math.min(100, score), factors };
  }).sort((x, y) => y.score - x.score);
}

function repeatRepairs(propertyIds, { days = 180, min = 3 } = {}) {
  if (!propertyIds.length) return [];
  return db.prepare(`SELECT w.property_id, p.name AS property_name, w.unit_id, u.unit_number, w.category, COUNT(*) AS jobs, MAX(w.created_at) AS last_at
    FROM work_orders w JOIN properties p ON p.id = w.property_id LEFT JOIN units u ON u.id = w.unit_id
    WHERE w.created_at >= datetime('now', ?) AND w.property_id IN (${propertyIds.map(() => '?').join(',')}) AND w.source != 'pm'
    GROUP BY w.property_id, w.unit_id, w.category HAVING COUNT(*) >= ? ORDER BY jobs DESC`).all(`-${days} days`, ...propertyIds, min);
}

// ---------------------------------------------------------------------------
// Bid comparison
// ---------------------------------------------------------------------------
/** Ranks bids by price (60%), speed (25%) and the vendor's track record (15%). */
function compareBids(workOrderId) {
  const bids = db.prepare(`SELECT b.*, v.company_name, v.coi_expires_on, v.w9_on_file,
      (SELECT COUNT(*) FROM work_orders w WHERE w.vendor_id = v.id AND w.status = 'completed') AS completed_jobs
    FROM bids b JOIN vendors v ON v.id = b.vendor_id WHERE b.work_order_id = ? ORDER BY b.amount_cents`).all(workOrderId);
  if (!bids.length) return [];
  const minAmt = Math.min(...bids.map((b) => b.amount_cents));
  const days = bids.map((b) => b.days_to_complete).filter((d) => d !== null);
  const minDays = days.length ? Math.min(...days) : null;
  const maxJobs = Math.max(1, ...bids.map((b) => b.completed_jobs));
  const today = new Date().toISOString().slice(0, 10);
  const median = medianOf(bids.map((b) => b.amount_cents));
  return bids.map((b) => {
    const price = minAmt / b.amount_cents;
    const speed = b.days_to_complete === null || minDays === null ? 0.5 : (minDays + 1) / (b.days_to_complete + 1);
    const record = b.completed_jobs / maxJobs;
    const flags = [];
    if (b.coi_expires_on && b.coi_expires_on < today) flags.push('insurance expired');
    if (!b.coi_expires_on) flags.push('no insurance on file');
    if (!b.w9_on_file) flags.push('no W-9');
    if (bids.length >= 3 && b.amount_cents > median * 1.5) flags.push('50%+ above the median bid');
    return { ...b, score: Math.round((price * 0.6 + speed * 0.25 + record * 0.15) * 100), flags };
  }).sort((x, y) => y.score - x.score);
}

function acceptBid(bidId, userId) {
  const b = db.prepare('SELECT * FROM bids WHERE id = ?').get(bidId);
  if (!b || b.status !== 'submitted') return null;
  db.exec('SAVEPOINT bid');
  try {
    db.prepare("UPDATE bids SET status = CASE WHEN id = ? THEN 'accepted' ELSE 'rejected' END, updated_at = datetime('now') WHERE work_order_id = ? AND status = 'submitted'").run(bidId, b.work_order_id);
    db.prepare("UPDATE work_orders SET vendor_id = ?, status = CASE WHEN status = 'new' THEN 'assigned' ELSE status END, responded_at = COALESCE(responded_at, datetime('now')), updated_at = datetime('now') WHERE id = ?").run(b.vendor_id, b.work_order_id);
    db.exec('RELEASE bid');
  } catch (e) { db.exec('ROLLBACK TO bid'); db.exec('RELEASE bid'); throw e; }
  void userId;
  return b;
}

function medianOf(xs) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

module.exports = {
  classify, triageRules, triageAi, triageQueue, suggestVendor, runPm, seedChecklist, inspectionItems, saveInspection,
  makeReadyBoard, vacancyCost, vacancySummary, startTurn, assetRisk, repeatRepairs, compareBids, acceptBid, medianOf, CHECKLIST,
};
