'use strict';
// Marketing: listing descriptions (template or AI), a fair-housing language
// check, an ILS syndication feed, a lead chat for listing pages, photo tags,
// and rent pricing and vacancy forecasts.

const crypto = require('node:crypto');
const { db } = require('../db');
const ai = require('./ai');

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const esc = (s) => String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

// ---------------------------------------------------------------------------
// Fair housing language check
// ---------------------------------------------------------------------------
// Phrases HUD and fair-housing groups flag in ads because they state or imply a
// preference by a protected class (race, color, religion, sex, disability,
// familial status, national origin, plus many state and local classes).
// A match is a prompt to rewrite, not a legal finding; describe the property,
// not the people you want living there.
const FAIR_HOUSING = [
  [/\b(no|without) (kids|children)\b|\badults? only\b|\bno families\b/i, 'familial status', 'Describe the unit instead (for example "one-bedroom"). Only qualifying senior housing may limit children.'],
  [/\b(perfect|ideal|great) for (a )?(single|couple|young professional|professionals|retirees|students|families|family)\b/i, 'familial status / age', 'Say who the space suits by its features ("quiet street", "home office"), not by the kind of household.'],
  [/\b(singles?|bachelor) (only|pad)\b|\bmature (person|couple|adults?)\b|\bempty.?nesters?\b|\bseniors? only\b/i, 'familial status / age', 'Remove: it describes the people you prefer.'],
  [/\b(christian|jewish|muslim|catholic|hindu|church.?going)\b/i, 'religion', 'Do not mention religion; name a nearby place of worship only as a landmark, if at all.'],
  [/\b(white|black|hispanic|latino|asian|caucasian|african.?american)s?\b(?! (appliances|cabinets|countertops|kitchen|walls|trim|paint))/i, 'race / color / national origin', 'Do not describe residents or neighbors by race, color or origin.'],
  [/\b(english|spanish) (only|speaking|speakers)\b|\bmust speak english\b|\b(no|without) (immigrants|foreigners)\b|\bcitizens? only\b/i, 'national origin', 'Remove: language or citizenship preferences can signal national-origin discrimination.'],
  [/\b(able.?bodied|no wheelchairs?|not (suitable|suited) for (the )?(disabled|handicapped)|must (be able to )?(climb|walk))\b|\b(handicapped|crippled)\b/i, 'disability', 'Describe accessibility features ("third-floor walk-up", "no elevator") instead of who can live there. Assistance animals are not pets.'],
  [/\bno (section 8|vouchers?|housing (choice )?vouchers?)\b/i, 'source of income (protected in many states and cities)', 'Many places ban refusing housing vouchers. Check your local rules before saying this.'],
  [/\b(no (pets|animals))\b(?!.*(assistance|service) animals)/i, 'disability (assistance animals)', 'If you say no pets, add that assistance animals are accommodated as the law requires.'],
  [/\b(exclusive|safe|quiet|good) neighbou?rhood\b|\bthe right (kind of )?(people|tenants)\b|\bselective\b/i, 'steering (coded language)', 'Words like these can read as steering. Name specific amenities or features instead.'],
  [/\b(male|female|man|woman|gentleman|lady) (only|preferred|roommate)\b/i, 'sex', 'Remove unless it is a shared living space where the law allows a roommate preference.'],
];

function fairHousingCheck(text) {
  const findings = [];
  for (const [re, cls, advice] of FAIR_HOUSING) {
    const m = String(text || '').match(re);
    if (m) findings.push({ phrase: m[0], protected_class: cls, advice });
  }
  return { ok: findings.length === 0, findings, notice: 'Automated screening only: it can miss problems and flag harmless text. Have a person review ads, and get legal advice for anything you are unsure about.' };
}

// ---------------------------------------------------------------------------
// Listing descriptions
// ---------------------------------------------------------------------------
function templateDescription(l, { tone = 'warm', highlights = '' } = {}) {
  const beds = l.bedrooms ? `${l.bedrooms}-bedroom` : 'studio';
  const baths = l.bathrooms ? `${l.bathrooms}-bath` : '';
  const kind = String(l.property_type || 'home').replace('_', ' ');
  const size = l.area_sqft ? ` with ${Number(l.area_sqft).toLocaleString('en-US')} sq ft` : '';
  const price = l.price ? ` ${l.deal_type === 'rent' ? `for ${usd.format(l.price)} a month` : `listed at ${usd.format(l.price)}`}` : '';
  const built = l.year_built ? ` Built in ${l.year_built}.` : '';
  const extra = highlights ? ` Highlights: ${highlights.trim().replace(/\.?$/, '.')}` : '';
  const open = tone === 'concise' ? `${beds} ${baths} ${kind} in ${l.city}${size}${price}.` : `Welcome to this ${beds}${baths ? `, ${baths}` : ''} ${kind} in ${l.city}${size}, available${price}.`;
  const close = l.deal_type === 'rent' ? ' Schedule a tour or apply online today.' : ' Contact us to arrange a showing.';
  return `${open}${built}${extra}${close}`.replace(/\s+/g, ' ').trim();
}

const DESCRIPTION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['title', 'description'],
  properties: { title: { type: 'string' }, description: { type: 'string' } },
};

async function aiDescription(l, { tone = 'warm', highlights = '' } = {}, userId) {
  const facts = {
    type: l.property_type, deal: l.deal_type, city: l.city, bedrooms: l.bedrooms, bathrooms: l.bathrooms,
    area_sqft: l.area_sqft, year_built: l.year_built, price: l.price, current_description: (l.description || '').slice(0, 2000), highlights: String(highlights).slice(0, 1000),
  };
  const out = await ai.json({
    feature: 'listing_description', userId, schema: DESCRIPTION_SCHEMA, effort: 'medium', maxTokens: 3000,
    system: 'You write real estate listing copy. Use only the facts given; never invent features, distances or amenities. '
      + 'Follow US fair housing rules: describe the property, never the kind of people who should live there (no references to race, color, religion, sex, disability, familial status, national origin, age, or coded words like "exclusive" or "perfect for singles"). '
      + `Tone: ${tone === 'concise' ? 'concise and factual' : tone === 'luxury' ? 'polished and upscale, without exaggeration' : 'warm and inviting'}. 80 to 160 words. Title under 70 characters. Plain text.`,
    content: JSON.stringify(facts),
  });
  return out;
}

/** Description with a fair-housing check of the result. Falls back to the template without AI. */
async function describe(listing, opts = {}, userId = null) {
  let title = listing.title;
  let description;
  let method = 'template';
  if (ai.enabled() && opts.useAi !== false) {
    const out = await aiDescription(listing, opts, userId);
    ({ title, description } = out);
    method = 'ai';
  } else description = templateDescription(listing, opts);
  return { title, description, method, check: fairHousingCheck(`${title} ${description}`) };
}

// ---------------------------------------------------------------------------
// ILS syndication feed (a common XML format partners can map from)
// ---------------------------------------------------------------------------
function createFeed(name, userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO ils_feeds (name, token_hash, token_prefix, created_by) VALUES (?, ?, ?, ?)')
    .run(String(name).slice(0, 120) || 'Listing feed', crypto.createHash('sha256').update(token).digest('hex'), token.slice(0, 6), userId);
  return token;
}

function feedByToken(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM ils_feeds WHERE token_hash = ? AND revoked_at IS NULL').get(crypto.createHash('sha256').update(String(token)).digest('hex'));
}

function ilsXml(feed, publicBaseUrl) {
  db.prepare("UPDATE ils_feeds SET last_fetched_at = datetime('now'), fetch_count = fetch_count + 1 WHERE id = ?").run(feed.id);
  const rows = db.prepare("SELECT * FROM listings WHERE status = 'active' ORDER BY id DESC LIMIT 2000").all();
  const imgs = db.prepare('SELECT filename FROM listing_images WHERE listing_id = ? ORDER BY position, id LIMIT 30');
  const items = rows.map((l) => {
    const photos = imgs.all(l.id).map((i) => `      <Photo>${esc(`${publicBaseUrl}/uploads/${i.filename}`)}</Photo>`).join('\n');
    return `  <Listing id="${l.id}">
    <Type>${esc(l.deal_type === 'rent' ? 'rental' : 'sale')}</Type>
    <PropertyType>${esc(l.property_type)}</PropertyType>
    <Title>${esc(l.title)}</Title>
    <Address><Street>${esc(l.address)}</Street><City>${esc(l.city)}</City></Address>
    ${l.latitude !== null && l.latitude !== undefined ? `<Geo><Latitude>${l.latitude}</Latitude><Longitude>${l.longitude}</Longitude></Geo>` : ''}
    <Price currency="USD"${l.deal_type === 'rent' ? ' period="month"' : ''}>${Number(l.price)}</Price>
    <Bedrooms>${Number(l.bedrooms) || 0}</Bedrooms>
    <Bathrooms>${Number(l.bathrooms) || 0}</Bathrooms>
    ${l.area_sqft ? `<SquareFeet>${Number(l.area_sqft)}</SquareFeet>` : ''}
    <Description>${esc(l.description)}</Description>
    <Url>${esc(`${publicBaseUrl}/listings/${l.id}`)}</Url>
    <ContactUrl>${esc(`${publicBaseUrl}/listings/${l.id}#inquiry`)}</ContactUrl>
    <Updated>${esc(l.created_at)}</Updated>
    <Photos>
${photos}
    </Photos>
  </Listing>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Listings generated="${new Date().toISOString()}" count="${rows.length}">\n${items.join('\n')}\n</Listings>\n`;
}

// ---------------------------------------------------------------------------
// Lead chat (listing pages) → guest cards
// ---------------------------------------------------------------------------
const CHAT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply', 'lead'],
  properties: {
    reply: { type: 'string' },
    lead: {
      type: 'object', additionalProperties: false, required: ['name', 'email', 'phone', 'move_in', 'bedrooms', 'budget', 'wants_tour'],
      properties: { name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, move_in: { type: 'string' }, bedrooms: { type: 'string' }, budget: { type: 'string' }, wants_tour: { type: 'boolean' } },
    },
  },
};

function chatSession(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM chat_sessions WHERE token_hash = ?').get(crypto.createHash('sha256').update(String(token)).digest('hex'));
}

function startChat(listingId) {
  const token = crypto.randomBytes(18).toString('base64url');
  db.prepare('INSERT INTO chat_sessions (token_hash, listing_id) VALUES (?, ?)').run(crypto.createHash('sha256').update(token).digest('hex'), listingId || null);
  return token;
}

const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i;
const PHONE_RE = /(\+?\d[\d\s().-]{8,}\d)/;

/** Scripted answers used when AI is off: facts from the listing, then ask for contact details. */
function scriptedReply(listing, text, known) {
  const t = text.toLowerCase();
  const parts = [];
  if (listing) {
    if (/price|rent|cost|how much/.test(t)) parts.push(`It's ${usd.format(listing.price)}${listing.deal_type === 'rent' ? ' a month' : ''}.`);
    if (/bed|room/.test(t)) parts.push(`It has ${listing.bedrooms} bedroom(s) and ${listing.bathrooms} bathroom(s).`);
    if (/size|sq|square|big/.test(t) && listing.area_sqft) parts.push(`It's about ${listing.area_sqft} sq ft.`);
    if (/where|address|located|location/.test(t)) parts.push(`It's at ${listing.address}, ${listing.city}.`);
    if (/pet|dog|cat/.test(t)) parts.push("Our team will confirm the pet policy for this home. Assistance animals are always accommodated.");
    if (/available|move|when/.test(t)) parts.push('Our team will confirm the move-in date.');
  }
  if (/tour|see it|visit|showing|view/.test(t)) parts.push("I'd be glad to set up a tour.");
  if (!known.email && !known.phone) parts.push('What is the best email or phone number for our leasing team to reach you?');
  else parts.push('Thanks! A member of our team will follow up shortly. Anything else you would like to know?');
  return parts.join(' ');
}

async function chatReply(token, text, { userId = null } = {}) {
  const s = chatSession(token);
  if (!s) return null;
  const msg = String(text || '').trim().slice(0, 1000);
  if (!msg) throw Object.assign(new Error('Write a message.'), { status: 400 });
  if (s.message_count >= 40) return { reply: 'Thanks for chatting! Our team will continue by email or phone.', ended: true };
  db.prepare("INSERT INTO chat_messages (session_id, role, body) VALUES (?, 'visitor', ?)").run(s.id, msg);
  const listing = s.listing_id ? db.prepare("SELECT * FROM listings WHERE id = ? AND status = 'active'").get(s.listing_id) : null;
  const history = db.prepare('SELECT role, body FROM chat_messages WHERE session_id = ? ORDER BY id').all(s.id);
  const visitorText = history.filter((m) => m.role === 'visitor').map((m) => m.body).join('\n');
  const lead = { email: (visitorText.match(EMAIL_RE) || [])[0] || '', phone: (visitorText.match(PHONE_RE) || [])[0] || '' };
  let reply;
  if (ai.enabled()) {
    try {
      const out = await ai.json({
        feature: 'lead_chat', userId, schema: CHAT_SCHEMA, effort: 'low', maxTokens: 1500,
        system: 'You are the leasing assistant on a property listing page. Answer only from the listing facts given; if you do not know, say the leasing team will confirm. '
          + 'Never discuss or ask about protected characteristics (race, religion, national origin, sex, disability, familial status, age), never say who would be a good fit, and never promise approval, discounts or availability. '
          + 'Politely collect name, email or phone, desired move-in date, bedrooms and budget, and offer a tour. Keep replies under 80 words. '
          + 'In "lead", return what the visitor has told you so far (empty strings if unknown).',
        content: `Listing: ${JSON.stringify(listing ? { title: listing.title, deal: listing.deal_type, price: listing.price, city: listing.city, address: listing.address, bedrooms: listing.bedrooms, bathrooms: listing.bathrooms, sqft: listing.area_sqft, description: (listing.description || '').slice(0, 1500) } : null)}\n\nConversation:\n${history.map((m) => `${m.role === 'visitor' ? 'Visitor' : 'Assistant'}: ${m.body}`).join('\n')}`,
      });
      reply = out.reply;
      Object.assign(lead, Object.fromEntries(Object.entries(out.lead).filter(([, v]) => v !== '' && v !== false)));
    } catch {
      reply = scriptedReply(listing, msg, lead);
    }
  } else reply = scriptedReply(listing, msg, lead);
  db.prepare("INSERT INTO chat_messages (session_id, role, body) VALUES (?, 'assistant', ?)").run(s.id, reply);
  db.prepare("UPDATE chat_sessions SET message_count = message_count + 2, last_at = datetime('now') WHERE id = ?").run(s.id);
  const prospectId = upsertChatProspect(s, listing, lead, history);
  return { reply, prospectId };
}

/** Turns a chat with contact details into a guest card on the property the listing's owner manages. */
function upsertChatProspect(session, listing, lead, history) {
  if (!lead.email && !lead.phone) return session.prospect_id;
  const propertyId = listing ? db.prepare('SELECT property_id FROM property_staff WHERE user_id = ? ORDER BY property_id LIMIT 1').get(listing.owner_id)?.property_id
    ?? db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get()?.id : db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get()?.id;
  if (!propertyId) return null;
  const [first = 'Chat', ...rest] = String(lead.name || 'Chat visitor').trim().split(/\s+/);
  const notes = `Chat transcript:\n${history.map((m) => `${m.role}: ${m.body}`).join('\n')}`.slice(0, 8000);
  if (session.prospect_id) {
    db.prepare("UPDATE prospects SET email = CASE WHEN email = '' THEN ? ELSE email END, phone = CASE WHEN phone = '' THEN ? ELSE phone END, notes = ?, updated_at = datetime('now'), last_activity_at = datetime('now') WHERE id = ?")
      .run(String(lead.email || '').slice(0, 200), String(lead.phone || '').slice(0, 40), notes, session.prospect_id);
    return session.prospect_id;
  }
  const { id } = db.prepare(`INSERT INTO prospects (property_id, listing_id, first_name, last_name, email, phone, source, stage, notes, tour_at)
    VALUES (?, ?, ?, ?, ?, ?, 'chat', 'new', ?, NULL) RETURNING id`)
    .get(propertyId, listing?.id ?? null, first.slice(0, 80), rest.join(' ').slice(0, 80), String(lead.email || '').slice(0, 200), String(lead.phone || '').slice(0, 40), notes);
  db.prepare('UPDATE chat_sessions SET prospect_id = ? WHERE id = ?').run(id, session.id);
  db.prepare("INSERT INTO prospect_activities (prospect_id, kind, body) VALUES (?, 'chat', 'Guest card created from web chat')").run(id);
  require('./workflows').fire('prospect.created', { entityType: 'prospect', entity: db.prepare('SELECT * FROM prospects WHERE id = ?').get(id), propertyId });
  return id;
}

// ---------------------------------------------------------------------------
// Photo tagging (AI vision)
// ---------------------------------------------------------------------------
const TAG_SCHEMA = { type: 'object', additionalProperties: false, required: ['room', 'tags', 'alt_text'], properties: { room: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, alt_text: { type: 'string' } } };

async function tagPhoto(imageId, userId) {
  const fs = require('node:fs');
  const path = require('node:path');
  const store = require('../db');
  const img = db.prepare('SELECT * FROM listing_images WHERE id = ?').get(imageId);
  if (!img) return null;
  const file = path.join(store.UPLOAD_DIR, path.basename(img.filename));
  const buf = fs.readFileSync(file);
  const mime = /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg';
  const out = await ai.json({
    feature: 'photo_tagging', userId, schema: TAG_SCHEMA, effort: 'low', maxTokens: 800,
    system: 'Tag a real estate listing photo. room: one of exterior, living room, kitchen, dining, bedroom, bathroom, office, laundry, garage, yard, pool, view, amenity, floor plan, other. tags: up to 8 short visible features (e.g. "hardwood floors", "stainless appliances"). alt_text: one factual sentence for screen readers. Describe the property only, never people.',
    content: [ai.fileBlock(buf, mime), { type: 'text', text: 'Tag this photo.' }],
  });
  const tags = [out.room, ...out.tags].map((t) => String(t).toLowerCase().trim().slice(0, 40)).filter(Boolean).slice(0, 9);
  db.prepare('UPDATE listing_images SET tags = ? WHERE id = ?').run(tags.join(', '), imageId);
  return { ...out, tags };
}

// ---------------------------------------------------------------------------
// Pricing and vacancy
// ---------------------------------------------------------------------------
/**
 * Suggested rent for a unit from comparable units in our own portfolio
 * (same bedrooms, same city, active leases in the last 12 months), adjusted
 * for size, plus MLS rental comps when a feed is connected. Shows its work;
 * a person sets the price.
 */
function rentSuggestion(unitId) {
  const u = db.prepare('SELECT u.*, p.city, p.state, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = ?').get(unitId);
  if (!u) return null;
  const comps = db.prepare(`SELECT l.rent_cents, un.area_sqft, un.unit_number, p.name AS property_name, l.start_date FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
    WHERE un.id != ? AND un.bedrooms = ? AND lower(p.city) = lower(?) AND l.status IN ('active', 'notice', 'ended') AND l.start_date >= date('now', '-365 days')
    ORDER BY l.start_date DESC LIMIT 25`).all(unitId, u.bedrooms, u.city);
  let mls = [];
  try {
    mls = db.prepare(`SELECT COALESCE(close_price_cents, list_price_cents) / 100.0 AS price, living_area_sqft AS sqft FROM mls_listings WHERE lower(city) = lower(?) AND bedrooms = ? AND property_type = 'rental' AND status IN ('active', 'sold') AND list_price_cents > 0 ORDER BY modification_ts DESC LIMIT 25`)
      .all(u.city, u.bedrooms);
  } catch { mls = []; }
  const perSqft = [...comps.filter((c) => c.area_sqft).map((c) => c.rent_cents / c.area_sqft), ...mls.filter((m) => m.sqft).map((m) => (m.price * 100) / m.sqft)];
  const rents = [...comps.map((c) => c.rent_cents), ...mls.map((m) => Math.round(m.price * 100))];
  const { medianOf } = require('./maintenance');
  let suggested = null, basis = '';
  if (u.area_sqft && perSqft.length >= 3) { suggested = Math.round((medianOf(perSqft) * u.area_sqft) / 500) * 500; basis = `median ${usd.format(medianOf(perSqft) / 100)}/sq ft × ${u.area_sqft} sq ft`; }
  else if (rents.length >= 2) { suggested = Math.round(medianOf(rents) / 500) * 500; basis = 'median comparable rent'; }
  // Vacancy pressure: units like this one sitting vacant nudge the price down.
  const vacant = db.prepare("SELECT COUNT(*) AS v, (SELECT COUNT(*) FROM units WHERE property_id = ? AND bedrooms = ?) AS n FROM units WHERE property_id = ? AND bedrooms = ? AND status IN ('vacant', 'make_ready')").get(u.property_id, u.bedrooms, u.property_id, u.bedrooms);
  let adjustment = 0;
  if (suggested && vacant.n >= 3 && vacant.v / vacant.n > 0.15) { adjustment = -0.02; suggested = Math.round((suggested * 0.98) / 500) * 500; }
  return {
    unit: u, current_cents: u.market_rent_cents, suggested_cents: suggested, basis, adjustment,
    comps: comps.slice(0, 10), mls_comps: mls.length, vacancy: vacant,
    note: suggested ? 'A starting point for a person to decide. Check local rent rules before raising rent on a current resident.' : 'Not enough comparable rents yet (need 2 or more in the same city with the same bedrooms).',
  };
}

/**
 * Units expected to be vacant in the next N days: leases ending (or on
 * notice) without a renewal or next lease, plus units vacant now, with
 * the average days a unit took to lease here.
 */
function vacancyForecast(propertyIds, { days = 90 } = {}) {
  if (!propertyIds.length) return { upcoming: [], vacant_now: 0, avg_days_to_lease: null, total_units: 0 };
  const ph = propertyIds.map(() => '?').join(',');
  const upcoming = db.prepare(`SELECT l.id AS lease_id, l.end_date, l.status, u.id AS unit_id, u.unit_number, p.name AS property_name, l.rent_cents
    FROM leases l JOIN units u ON u.id = l.unit_id JOIN properties p ON p.id = u.property_id
    WHERE u.property_id IN (${ph}) AND l.status IN ('active', 'notice') AND l.end_date IS NOT NULL AND l.end_date BETWEEN date('now') AND date('now', ?)
      AND NOT EXISTS (SELECT 1 FROM leases n WHERE n.unit_id = l.unit_id AND n.id != l.id AND n.start_date > l.start_date AND n.status IN ('draft', 'pending_signature', 'active'))
    ORDER BY l.end_date`).all(...propertyIds, `+${days} days`);
  const totals = db.prepare(`SELECT COUNT(*) AS n, SUM(status IN ('vacant', 'make_ready')) AS v FROM units WHERE property_id IN (${ph})`).get(...propertyIds);
  const gaps = db.prepare(`SELECT julianday(n.start_date) - julianday(l.end_date) AS gap FROM leases l JOIN leases n ON n.unit_id = l.unit_id AND n.start_date > l.end_date
    JOIN units u ON u.id = l.unit_id WHERE u.property_id IN (${ph}) AND l.end_date IS NOT NULL AND n.id = (SELECT id FROM leases x WHERE x.unit_id = l.unit_id AND x.start_date > l.end_date ORDER BY x.start_date LIMIT 1)`).all(...propertyIds).map((g) => g.gap).filter((g) => g >= 0 && g < 365);
  const avg = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null;
  const atRisk = upcoming.reduce((s, l) => s + l.rent_cents * ((avg ?? 30) / 30), 0);
  return { upcoming, vacant_now: totals.v || 0, total_units: totals.n || 0, avg_days_to_lease: avg, rent_at_risk_cents: Math.round(atRisk), days };
}

module.exports = {
  fairHousingCheck, templateDescription, describe, createFeed, feedByToken, ilsXml,
  startChat, chatSession, chatReply, scriptedReply, tagPhoto, rentSuggestion, vacancyForecast, FAIR_HOUSING,
};
