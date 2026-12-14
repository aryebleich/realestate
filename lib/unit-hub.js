'use strict';
// The unit page: one rentable unit on a single screen. Who lives there, what
// they pay against market rent, the lease history and vacancy, repairs,
// inspections, equipment and upkeep in the unit. Read-only; callers check
// access to the property first and pass which sections the person may see.

const { db } = require('../db');

const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(`${String(b).slice(0, 10)}T00:00:00Z`) - new Date(`${String(a).slice(0, 10)}T00:00:00Z`)) / 864e5);

const residentsOf = (leaseId) => db.prepare(`SELECT r.id, r.first_name, r.last_name, r.email, r.phone, lr.role FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id
  WHERE lr.lease_id = ? ORDER BY lr.role = 'primary' DESC, r.last_name, r.first_name`).all(leaseId);

/**
 * Everything on the unit page. `sees` says which sections the person may see:
 * { accounting, maintenance, leasing, tenants }.
 */
function forUnit(unitId, sees = {}) {
  const unit = db.prepare('SELECT * FROM units WHERE id = ?').get(unitId);
  if (!unit) return null;
  const property = db.prepare('SELECT id, name, property_type, address_line1, address_line2, city, state, postal_code FROM properties WHERE id = ?').get(unit.property_id);
  const now = today();

  const leases = db.prepare(`SELECT l.id, l.status, l.start_date, l.end_date, l.rent_cents, l.deposit_cents,
      (SELECT r.first_name || ' ' || r.last_name FROM lease_residents lr JOIN residents r ON r.id = lr.resident_id WHERE lr.lease_id = l.id ORDER BY lr.role = 'primary' DESC, lr.resident_id LIMIT 1) AS resident
    FROM leases l WHERE l.unit_id = ? ORDER BY l.start_date DESC, l.id DESC`).all(unit.id);
  const current = leases.find((l) => ['active', 'notice'].includes(l.status)) || null;
  const upcoming = leases.find((l) => ['pending_signature', 'draft'].includes(l.status)) || null;

  let lease = null;
  if (current) {
    lease = { ...current, people: sees.tenants || sees.leasing ? residentsOf(current.id) : [], daysLeft: current.end_date ? daysBetween(now, current.end_date) : null };
    if (sees.accounting) {
      const accounting = require('./accounting');
      lease.balance_cents = accounting.leaseBalance(current.id);
      lease.past_due_cents = db.prepare(`SELECT COALESCE(SUM(c.amount_cents - COALESCE((SELECT SUM(pa.amount_cents) FROM payment_allocations pa WHERE pa.charge_id = c.id), 0)), 0) AS s
        FROM charges c WHERE c.lease_id = ? AND c.status = 'open' AND c.due_date < ?`).get(current.id, now).s;
      lease.payments = db.prepare("SELECT id, amount_cents, method, received_on, status FROM payments WHERE lease_id = ? ORDER BY received_on DESC, id DESC LIMIT 6").all(current.id);
    }
    if (sees.leasing) {
      lease.insurance = db.prepare('SELECT carrier, policy_number, expires_on, verified FROM insurance_policies WHERE lease_id = ? ORDER BY expires_on DESC LIMIT 1').get(current.id) || null;
    }
  }

  // Vacancy: days since the last lease ended (or since the unit was added).
  let vacantDays = null;
  if (!current) {
    const lastEnd = leases.filter((l) => l.status === 'ended').map((l) => l.end_date).filter((d) => d && d <= now).sort().pop();
    vacantDays = Math.max(0, daysBetween(lastEnd || unit.created_at, now));
  }
  const rentGap = current && unit.market_rent_cents ? unit.market_rent_cents - current.rent_cents : null;

  const out = {
    unit, property, lease, upcoming, vacantDays, rentGap,
    history: sees.leasing || sees.accounting ? leases.slice(0, 20) : [],
    leaseCount: leases.length,
  };

  if (sees.maintenance) {
    out.openWork = db.prepare("SELECT id, title, status, priority, created_at FROM work_orders WHERE unit_id = ? AND status NOT IN ('completed', 'cancelled') ORDER BY created_at DESC").all(unit.id);
    out.doneWork = db.prepare("SELECT id, title, status, completed_at, created_at FROM work_orders WHERE unit_id = ? AND status IN ('completed', 'cancelled') ORDER BY COALESCE(completed_at, created_at) DESC LIMIT 5").all(unit.id);
    out.workTotal = db.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE unit_id = ?').get(unit.id).n;
    out.inspections = db.prepare("SELECT id, kind, status, scheduled_on, completed_on FROM inspections WHERE unit_id = ? AND status != 'cancelled' ORDER BY scheduled_on DESC LIMIT 6").all(unit.id);
    out.assets = db.prepare('SELECT id, kind, name, installed_on, last_service_on FROM assets WHERE unit_id = ? ORDER BY kind, name').all(unit.id);
    out.upkeep = db.prepare('SELECT id, title, next_due_on FROM pm_schedules WHERE unit_id = ? AND active = 1 ORDER BY next_due_on LIMIT 8').all(unit.id);
    out.turn = db.prepare("SELECT id, title, status, due_on FROM turn_tasks WHERE unit_id = ? AND status != 'done' ORDER BY due_on IS NULL, due_on").all(unit.id);
  }
  // Neighbours: previous and next unit in the property, for quick paging.
  const siblings = db.prepare('SELECT id, unit_number FROM units WHERE property_id = ? ORDER BY CAST(unit_number AS INTEGER), unit_number').all(unit.property_id);
  const i = siblings.findIndex((s) => s.id === unit.id);
  out.prev = i > 0 ? siblings[i - 1] : null;
  out.next = i >= 0 && i < siblings.length - 1 ? siblings[i + 1] : null;
  out.position = { index: i + 1, of: siblings.length };
  return out;
}

module.exports = { forUnit };
