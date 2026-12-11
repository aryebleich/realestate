'use strict';
// Demo data: a realistic portfolio for trying the platform, training staff
// and testing speed (default 100 properties, about 700 units). The same seed
// always builds the same data. Every record goes through the normal code
// paths, so the books balance and the pages work as they would with real data.
//
// Never run against a live database: scripts/demo.js refuses when the
// database already has properties. All names, emails (example.com) and phone
// numbers (555) are made up.

const { db } = require('../db');
const R = require('./resources');
const accounting = require('./accounting');
const { runWithContext } = require('./audit');

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    chance: (p) => next() < p,
  };
}

const CITIES = [
  ['Dayton', 'OH', '454', 1.0], ['Columbus', 'OH', '432', 1.1], ['Akron', 'OH', '443', 0.95], ['Indianapolis', 'IN', '462', 1.05],
  ['Louisville', 'KY', '402', 1.0], ['Nashville', 'TN', '372', 1.35], ['Charlotte', 'NC', '282', 1.3], ['Raleigh', 'NC', '276', 1.3],
  ['Atlanta', 'GA', '303', 1.4], ['Tampa', 'FL', '336', 1.45], ['Austin', 'TX', '787', 1.5], ['Dallas', 'TX', '752', 1.35],
  ['Phoenix', 'AZ', '850', 1.3], ['Denver', 'CO', '802', 1.55], ['Kansas City', 'MO', '641', 1.0], ['Milwaukee', 'WI', '532', 1.0],
];
const STREETS = ['Maple', 'Oak', 'Cedar', 'Birch', 'Elm', 'Willow', 'Pine', 'Spruce', 'Chestnut', 'Walnut', 'Hickory', 'Aspen', 'Juniper', 'Magnolia', 'Laurel', 'Sycamore', 'Poplar', 'Hawthorn', 'Linden', 'Alder'];
const SUFFIX = ['Street', 'Avenue', 'Road', 'Lane', 'Drive', 'Court', 'Place', 'Way', 'Boulevard'];
const NAMES_A = ['Maple', 'Harbor', 'Summit', 'Riverside', 'Parkview', 'Lakeside', 'Westgate', 'Northfield', 'Cedar', 'Willow', 'Stonebridge', 'Briar', 'Meadow', 'Hillcrest', 'Fairway', 'Oakmont', 'Brookside', 'Kingsley', 'Ashford', 'Granite'];
const NAMES_B = { multifamily: ['Apartments', 'Flats', 'Commons', 'Lofts', 'Residences', 'Gardens', 'Terrace'], single_family: ['House', 'Cottage', 'Home'], commercial: ['Plaza', 'Center', 'Business Park', 'Office Suites'], mixed_use: ['Square', 'Crossing', 'Market Lofts'] };
const FIRST = ['Ava', 'Liam', 'Mia', 'Noah', 'Emma', 'Lucas', 'Sofia', 'Ethan', 'Zoe', 'Mateo', 'Chloe', 'Omar', 'Priya', 'Diego', 'Hana', 'Kofi', 'Lena', 'Ravi', 'Nora', 'Sam', 'Grace', 'Theo', 'Isla', 'Malik', 'Yuki', 'Elena', 'Jamal', 'Ines', 'Caleb', 'Amara', 'Felix', 'Leah', 'Arjun', 'Maya', 'Owen', 'Talia'];
const LAST = ['Nguyen', 'Garcia', 'Smith', 'Patel', 'Johnson', 'Kim', 'Brown', 'Lopez', 'Okafor', 'Rossi', 'Cohen', 'Silva', 'Martin', 'Chen', 'Walker', 'Haddad', 'Novak', 'Reyes', 'Murphy', 'Singh', 'Adams', 'Torres', 'Dubois', 'Khan', 'Bauer', 'Mensah', 'Park', 'Rivera', 'Ito', 'Bennett'];
const TRADES = ['plumbing', 'electrical', 'hvac', 'appliance', 'roofing', 'landscaping', 'cleaning', 'pest', 'painting', 'locksmith', 'general'];
const ISSUES = [
  ['Kitchen sink leaking under cabinet', 'plumbing'], ['No hot water', 'plumbing'], ['Toilet runs constantly', 'plumbing'],
  ['Outlet in bedroom not working', 'electrical'], ['Hallway light flickering', 'electrical'], ['AC not cooling', 'hvac'],
  ['Furnace making loud noise', 'hvac'], ['Dishwasher will not drain', 'appliance'], ['Refrigerator too warm', 'appliance'],
  ['Roof leak over living room', 'roofing'], ['Overgrown hedges at entrance', 'landscaping'], ['Ants in kitchen', 'pest'],
  ['Scuffed walls after move-out', 'painting'], ['Front door lock sticking', 'locksmith'], ['Window screen torn', 'general'],
];

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const monthStart = (s, back) => { const d = new Date(`${s}T00:00:00Z`); return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1))); };

/**
 * Builds the portfolio. Returns counts. ax: an admin access object; userId:
 * the admin's user id (recorded as the author in the change history).
 */
function build({ ax, userId = null, properties = 100, seed = 7, today = accounting.today() } = {}) {
  if (!ax || !ax.isAdmin) throw new Error('Demo data needs an admin.');
  const n = Math.max(1, Math.min(1000, Number(properties) || 100));
  const r = rng(seed);
  const counts = { owners: 0, properties: 0, units: 0, residents: 0, leases: 0, charges: 0, payments: 0, vendors: 0, work_orders: 0, prospects: 0, bills: 0, tasks: 0, collection_cases: 0 };
  const months = [2, 1, 0].map((b) => monthStart(today, b)).filter((d) => d <= today);
  const person = () => [r.pick(FIRST), r.pick(LAST)];
  let seq = 0;
  const email = (f, l) => `${f}.${l}.${++seq}@example.com`.toLowerCase();
  const phone = () => `555-${String(r.int(100, 999))}-${String(r.int(1000, 9999))}`;

  return runWithContext({ userId, ip: 'demo' }, () => {
    db.exec('BEGIN');
    try {
      // Owners: a mix of LLCs and individuals; each owns several properties.
      const owners = [];
      const ownerCount = Math.max(1, Math.round(n / 3.5));
      for (let i = 0; i < ownerCount; i++) {
        const [f, l] = person();
        const llc = r.chance(0.7);
        owners.push(R.create(ax, 'owners', { name: llc ? `${r.pick(NAMES_A)} ${l} Holdings LLC` : `${f} ${l}`, entity_type: llc ? 'llc' : 'individual', email: email(f, l), phone: phone(), tax_id_last4: String(r.int(1000, 9999)) }));
      }
      counts.owners = owners.length;

      const vendors = [];
      for (let i = 0; i < Math.max(4, Math.round(n / 4)); i++) {
        const trade = TRADES[i % TRADES.length];
        const [f, l] = person();
        vendors.push(R.create(ax, 'vendors', { company_name: `${l} ${trade === 'hvac' ? 'Heating & Air' : trade.charAt(0).toUpperCase() + trade.slice(1)} ${r.pick(['Co.', 'Services', 'Pros', 'LLC'])}`, trade, email: email(f, l), phone: phone(), coi_expires_on: addDays(today, r.int(-30, 330)), w9_on_file: r.chance(0.85) ? 1 : 0 }));
      }
      counts.vendors = vendors.length;
      const vendorFor = (trade) => vendors.find((v) => v.trade === trade) || r.pick(vendors);

      const used = new Set();
      const uniqueName = (base, city) => {
        for (const cand of [base, `${base} ${city}`, `${base} II`, `${base} ${city} II`]) if (!used.has(cand)) { used.add(cand); return cand; }
        const cand = `${base} ${used.size}`; used.add(cand); return cand;
      };
      const allLeases = [];
      for (let p = 0; p < n; p++) {
        const roll = r.next();
        const type = roll < 0.6 ? 'multifamily' : roll < 0.85 ? 'single_family' : roll < 0.95 ? 'commercial' : 'mixed_use';
        const [city, state, zip, costIdx] = r.pick(CITIES);
        const street = `${r.int(10, 9800)} ${r.pick(STREETS)} ${r.pick(SUFFIX)}`;
        const name = type === 'single_family' ? `${street.split(' ').slice(1, 3).join(' ')} ${r.pick(NAMES_B.single_family)}` : `${r.pick(NAMES_A)} ${r.pick(NAMES_B[type])}`;
        const unitsN = type === 'single_family' ? 1 : type === 'commercial' ? r.int(3, 6) : type === 'mixed_use' ? r.int(6, 12) : r.int(6, 16);
        const baseRent = Math.round(r.int(900, 1300) * costIdx / 5) * 5;
        const price = Math.round(baseRent * unitsN * r.int(95, 140)) * 100;
        const prop = R.create(ax, 'properties', {
          name: uniqueName(name, city), property_type: type, address_line1: street, city, state, postal_code: `${zip}${String(r.int(10, 99))}`, country: 'US',
          year_built: r.int(1925, 2022), portfolio: r.pick(['Core', 'Value-add', 'Growth']), management_fee_pct: r.pick([6, 7, 8, 10]),
          late_fee_grace_days: 5, late_fee_cents: r.pick([5000, 7500, 10000]),
          purchase_price_cents: price, purchase_date: addDays(today, -r.int(400, 4000)), estimated_value_cents: Math.round(price * (1 + r.int(-5, 45) / 100)),
          property_tax_annual_cents: Math.round(price * 0.014), insurance_premium_annual_cents: Math.round(price * 0.004), insurance_renews_on: addDays(today, r.int(10, 360)),
          water_paid_by: type === 'single_family' ? 'tenant' : 'owner', electric_paid_by: 'tenant', gas_paid_by: 'tenant', trash_paid_by: 'owner',
        });
        counts.properties++;
        R.setPropertyOwner(ax, prop.id, { owner_id: owners[p % owners.length].id, ownership_pct: 100 });

        for (let u = 0; u < unitsN; u++) {
          const commercial = type === 'commercial' || (type === 'mixed_use' && u < 2);
          const beds = commercial ? 0 : type === 'single_family' ? r.int(2, 4) : r.int(0, 3);
          const sqft = commercial ? r.int(900, 4500) : 450 + beds * 280 + r.int(0, 200);
          const rent = commercial ? Math.round(sqft * r.int(18, 32) / 12 * costIdx / 5) * 500 : Math.round((baseRent + beds * 220 * costIdx) / 5) * 500;
          const occupied = r.chance(commercial ? 0.85 : 0.93);
          const unit = R.create(ax, 'units', {
            property_id: prop.id, unit_number: type === 'single_family' ? '1' : commercial ? String(100 + u + 1) : `${Math.floor(u / 6) + 1}${String.fromCharCode(65 + (u % 6))}`,
            bedrooms: beds, bathrooms: commercial ? 1 : Math.max(1, beds - (r.chance(0.5) ? 1 : 0)), area_sqft: sqft, market_rent_cents: rent,
            status: occupied ? (r.chance(0.04) ? 'notice' : 'occupied') : r.pick(['vacant', 'vacant', 'make_ready']),
          });
          counts.units++;
          if (!occupied) continue;

          const [f, l] = person();
          const res = R.create(ax, 'residents', { first_name: f, last_name: l, email: email(f, l), phone: phone(), pets: r.chance(0.3) ? r.pick(['1 cat', '1 dog', '2 cats']) : null });
          counts.residents++;
          const start = monthStart(today, r.int(3, 26));
          const lease = R.create(ax, 'leases', {
            unit_id: unit.id, status: 'active', start_date: start, end_date: commercial ? addDays(start, 365 * r.int(3, 7) - 1) : addDays(start, 365 * r.int(1, 2) - 1 + (r.chance(0.3) ? 365 : 0)),
            rent_cents: rent, deposit_cents: commercial ? rent * 2 : rent, rent_due_day: 1, lease_type: commercial ? r.pick(['nnn', 'modified_gross', 'gross']) : 'residential_fixed',
          });
          R.addLeaseResident(ax, lease.id, { resident_id: res.id });
          counts.leases++;
          allLeases.push({ lease, rent, prop });
        }

        // Repairs: a few per property, recent ones still open.
        const woN = Math.max(0, Math.round(unitsN / 4) + r.int(-1, 2));
        for (let w = 0; w < woN; w++) {
          const [title, trade] = r.pick(ISSUES);
          const status = r.pick(['new', 'assigned', 'in_progress', 'completed', 'completed', 'completed', 'on_hold']);
          const vendor = status === 'new' ? null : vendorFor(trade);
          R.create(ax, 'work_orders', { property_id: prop.id, vendor_id: vendor ? vendor.id : null, title, description: `${title}. Reported by the tenant.`, category: trade, priority: r.pick(['low', 'normal', 'normal', 'normal', 'high', title.includes('leak') ? 'emergency' : 'normal']), status });
          counts.work_orders++;
        }
        // Interested renters.
        if (type !== 'commercial') {
          for (let k = r.int(0, 2); k > 0; k--) {
            const [f, l] = person();
            R.create(ax, 'prospects', { property_id: prop.id, first_name: f, last_name: l, email: email(f, l), phone: phone(), source: r.pick(['website', 'ils', 'phone', 'walk_in', 'referral', 'social']), stage: r.pick(['new', 'contacted', 'tour_scheduled', 'toured', 'applied', 'lost']), desired_move_in: addDays(today, r.int(10, 75)), budget_cents: baseRent * 100 + r.int(-2, 6) * 5000, bedrooms: r.int(0, 3) });
            counts.prospects++;
          }
        }
        // Bills: utilities and grounds each month, repairs now and then.
        for (const m of months) {
          const lines = [['utilities', 'Water and sewer', r.int(80, 220) * unitsN], ['grounds', 'Landscaping', r.int(150, 450)]];
          if (r.chance(0.5)) lines.push(['repairs', 'Repairs', r.int(150, 1800)]);
          for (const [key, desc, dollars] of lines) {
            const acct = db.prepare('SELECT id FROM gl_accounts WHERE system_key = ?').get(key).id;
            const vendor = key === 'grounds' ? vendorFor('landscaping') : key === 'repairs' ? vendorFor('general') : null;
            const bill = R.create(ax, 'bills', { property_id: prop.id, vendor_id: vendor ? vendor.id : null, account_id: acct, invoice_number: `INV-${r.int(10000, 99999)}`, bill_date: addDays(m, r.int(2, 20)) > today ? today : addDays(m, r.int(2, 20)), due_date: addDays(m, 30), amount_cents: dollars * 100, description: `${desc} · ${m.slice(0, 7)}` });
            accounting.approveBill(bill.id, ax, { viaRule: false });
            if (m < monthStart(today, 0)) accounting.payBill(bill.id, { paid_on: addDays(m, 25), method: 'ach' }, ax);
            counts.bills++;
          }
        }
      }

      // Rent for the last three months, and how each tenant paid.
      const late = [];
      for (const { lease, rent } of allLeases) {
        const habit = r.next(); // < .88 on time; < .94 this month short; < .97 two months behind; else pays late
        for (const [i, m] of months.entries()) {
          if (m < lease.start_date) continue;
          accounting.createCharge({ lease_id: lease.id, kind: 'rent', amount_cents: rent, due_date: m, period: m.slice(0, 7) }, userId);
          counts.charges++;
          const last = i === months.length - 1;
          let amount = rent; let on = addDays(m, r.int(0, 3));
          if (habit >= 0.88 && habit < 0.94 && last) amount = r.chance(0.5) ? Math.round(rent / 2) : 0;
          else if (habit >= 0.94 && habit < 0.97 && i >= months.length - 2) amount = 0;
          else if (habit >= 0.97) on = addDays(m, r.int(8, 20));
          if (on > today) amount = 0;
          if (amount > 0) {
            R.create(ax, 'payments', { lease_id: lease.id, amount_cents: amount, method: r.pick(['ach', 'ach', 'ach', 'card', 'check']), received_on: on, reference: `DEMO-${lease.id}-${m.slice(0, 7)}` });
            counts.payments++;
          }
        }
        if (habit >= 0.9 && habit < 0.97) late.push(lease);
      }
      // Late rent cases for the worst accounts.
      const C = require('./collections');
      for (const lease of late.slice(0, Math.ceil(late.length * 0.6))) {
        if (C.pastDue(lease.id).cents <= 0) continue;
        const cid = C.open(ax, lease.id, { note: 'Opened from the late rent list' });
        if (r.chance(0.6)) C.log(ax, cid, { kind: r.pick(['call', 'email', 'text']), body: r.pick(['Left a voicemail about the balance.', 'Tenant says pay day is Friday.', 'Sent the balance and a link to pay online.']) });
        counts.collection_cases++;
      }

      // To-dos for the office.
      const props = db.prepare('SELECT id, name FROM properties ORDER BY id DESC LIMIT ?').all(n);
      for (let t = 0; t < Math.max(3, Math.round(n / 4)); t++) {
        const p = r.pick(props);
        R.create(ax, 'tasks', { title: r.pick(['Renew insurance', 'Schedule annual inspection', 'Call about renewal', 'Order smoke detectors', 'Update listing photos', 'Review vendor quote']), detail: `For ${p.name}`, property_id: p.id, due_on: addDays(today, r.int(-5, 30)), status: r.chance(0.8) ? 'open' : 'done' });
        counts.tasks++;
      }
      db.exec('COMMIT');
      return counts;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  });
}

module.exports = { build, rng };
