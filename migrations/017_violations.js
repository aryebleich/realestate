'use strict';
// HOA and association violations: a rule library (covenants), violations with
// a cure date, and a timeline of notices, hearings, fines and responses.
// Additive: new tables, plus the new "HOA & violations" staff section on the
// built-in property manager role (edit), so managers keep doing what they did.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE violation_rules (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id        INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      code               TEXT    NOT NULL DEFAULT '' CHECK (length(code) <= 30),
      title              TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      description        TEXT    NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
      default_fine_cents INTEGER CHECK (default_fine_cents IS NULL OR default_fine_cents >= 0),
      cure_days          INTEGER NOT NULL DEFAULT 14 CHECK (cure_days BETWEEN 0 AND 365),
      active             INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE violations (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id       INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id           INTEGER REFERENCES units(id) ON DELETE SET NULL,
      lease_id          INTEGER REFERENCES leases(id) ON DELETE SET NULL,
      rule_id           INTEGER REFERENCES violation_rules(id) ON DELETE SET NULL,
      title             TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
      description       TEXT    NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
      location          TEXT    NOT NULL DEFAULT '' CHECK (length(location) <= 200),
      observed_on       TEXT    NOT NULL,
      cure_by           TEXT,
      status            TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'notice_sent', 'hearing', 'fined', 'cured', 'dismissed', 'closed')),
      notice_level      INTEGER NOT NULL DEFAULT 0 CHECK (notice_level BETWEEN 0 AND 3),
      fines_cents       INTEGER NOT NULL DEFAULT 0 CHECK (fines_cents >= 0),
      reported_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      closed_at         TEXT
    );
    CREATE INDEX idx_violations_property ON violations(property_id, status);
    CREATE INDEX idx_violations_lease ON violations(lease_id);

    CREATE TABLE violation_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      violation_id  INTEGER NOT NULL REFERENCES violations(id) ON DELETE CASCADE,
      kind          TEXT    NOT NULL CHECK (kind IN ('opened', 'note', 'notice', 'hearing_scheduled', 'hearing_held', 'fine', 'fine_void', 'cured', 'not_cured', 'dismissed', 'reopened', 'response', 'closed')),
      body          TEXT    NOT NULL DEFAULT '' CHECK (length(body) <= 4000),
      notice_level  INTEGER,
      hearing_at    TEXT,
      hearing_place TEXT,
      outcome       TEXT    CHECK (outcome IS NULL OR outcome IN ('upheld', 'dismissed', 'continued')),
      amount_cents  INTEGER CHECK (amount_cents IS NULL OR amount_cents > 0),
      charge_id     INTEGER REFERENCES charges(id) ON DELETE SET NULL,
      shared        INTEGER NOT NULL DEFAULT 1 CHECK (shared IN (0, 1)),
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_violation_events ON violation_events(violation_id, id);
  `);
  for (const t of ['violation_rules', 'violations', 'violation_events']) createAuditTriggers(db, t);

  // Built-in property manager role: edit the new section (custom roles start at "none").
  const pm = db.prepare("SELECT id, permissions FROM staff_roles WHERE key = 'property_manager'").get();
  if (pm) {
    const perms = JSON.parse(pm.permissions || '{}');
    if (!perms.associations) {
      perms.associations = 'edit';
      db.prepare('UPDATE staff_roles SET permissions = ? WHERE id = ?').run(JSON.stringify(perms), pm.id);
    }
  }
};
