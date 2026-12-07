'use strict';
// Property-management foundation.
//
// Purely additive: no existing table, column or role is changed or removed.
//  - Portfolio: properties > buildings > units, floor plans
//  - People: owners (+ ownership shares), residents, vendors, property staff
//  - Leasing: leases, lease residents
//  - Operations / money: work orders, payments
//  - Documents attached to any of the above
//  - Roles: user_roles adds property_manager / owner / vendor / resident on top
//    of the existing users.role (user | admin), which keeps working unchanged
//  - listings.unit_id links a public listing to a managed unit (optional)
//  - audit_log: append-only, hash-chained, written by triggers on financial,
//    lease and listing tables
//
// Money is stored as integer cents; dates as ISO YYYY-MM-DD text.

const { createAuditTriggers } = require('../lib/audit');

const AUDITED_TABLES = ['payments', 'leases', 'lease_residents', 'property_ownerships', 'listings', 'listing_images'];

const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE user_roles (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role       TEXT    NOT NULL CHECK (role IN ('property_manager', 'owner', 'vendor', 'resident')),
      granted_at TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, role)
    );

    CREATE TABLE properties (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT    NOT NULL,
      property_type TEXT    NOT NULL DEFAULT 'residential'
                    CHECK (property_type IN ('residential', 'multifamily', 'single_family', 'commercial', 'mixed_use', 'hoa', 'student', 'short_term')),
      address_line1 TEXT    NOT NULL,
      address_line2 TEXT    NOT NULL DEFAULT '',
      city          TEXT    NOT NULL,
      state         TEXT    NOT NULL DEFAULT '',
      postal_code   TEXT    NOT NULL DEFAULT '',
      country       TEXT    NOT NULL DEFAULT 'US',
      year_built    INTEGER CHECK (year_built IS NULL OR year_built BETWEEN 1600 AND 2100),
      notes         TEXT    NOT NULL DEFAULT '',
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- Property managers assigned to a property.
    CREATE TABLE property_staff (
      property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role        TEXT    NOT NULL DEFAULT 'manager' CHECK (role IN ('manager')),
      PRIMARY KEY (property_id, user_id)
    );
    CREATE INDEX idx_property_staff_user ON property_staff(user_id);

    CREATE TABLE buildings (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      name        TEXT    NOT NULL,
      floors      INTEGER CHECK (floors IS NULL OR floors BETWEEN 0 AND 300),
      year_built  INTEGER CHECK (year_built IS NULL OR year_built BETWEEN 1600 AND 2100),
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_buildings_property ON buildings(property_id);

    CREATE TABLE floor_plans (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id     INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      name            TEXT    NOT NULL,
      bedrooms        INTEGER NOT NULL DEFAULT 0 CHECK (bedrooms BETWEEN 0 AND 50),
      bathrooms       REAL    NOT NULL DEFAULT 0 CHECK (bathrooms BETWEEN 0 AND 50),
      area_sqft       INTEGER CHECK (area_sqft IS NULL OR area_sqft >= 0),
      base_rent_cents INTEGER CHECK (base_rent_cents IS NULL OR base_rent_cents >= 0),
      description     TEXT    NOT NULL DEFAULT '',
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_floor_plans_property ON floor_plans(property_id);

    CREATE TABLE units (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id       INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      building_id       INTEGER REFERENCES buildings(id) ON DELETE SET NULL,
      floor_plan_id     INTEGER REFERENCES floor_plans(id) ON DELETE SET NULL,
      unit_number       TEXT    NOT NULL,
      bedrooms          INTEGER NOT NULL DEFAULT 0 CHECK (bedrooms BETWEEN 0 AND 50),
      bathrooms         REAL    NOT NULL DEFAULT 0 CHECK (bathrooms BETWEEN 0 AND 50),
      area_sqft         INTEGER CHECK (area_sqft IS NULL OR area_sqft >= 0),
      market_rent_cents INTEGER CHECK (market_rent_cents IS NULL OR market_rent_cents >= 0),
      status            TEXT    NOT NULL DEFAULT 'vacant'
                        CHECK (status IN ('vacant', 'occupied', 'notice', 'make_ready', 'offline')),
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (property_id, unit_number)
    );
    CREATE INDEX idx_units_property ON units(property_id);

    CREATE TABLE owners (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      name          TEXT    NOT NULL,
      entity_type   TEXT    NOT NULL DEFAULT 'individual'
                    CHECK (entity_type IN ('individual', 'llc', 'corporation', 'partnership', 'trust', 'other')),
      email         TEXT    NOT NULL DEFAULT '' COLLATE NOCASE,
      phone         TEXT    NOT NULL DEFAULT '',
      tax_id_last4  TEXT    NOT NULL DEFAULT '' CHECK (tax_id_last4 = '' OR (length(tax_id_last4) = 4 AND tax_id_last4 GLOB '[0-9][0-9][0-9][0-9]')),
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_owners_user ON owners(user_id);

    CREATE TABLE property_ownerships (
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      owner_id      INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
      ownership_pct REAL    NOT NULL DEFAULT 100 CHECK (ownership_pct > 0 AND ownership_pct <= 100),
      PRIMARY KEY (property_id, owner_id)
    );
    CREATE INDEX idx_ownerships_owner ON property_ownerships(owner_id);

    CREATE TABLE residents (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      first_name TEXT    NOT NULL,
      last_name  TEXT    NOT NULL,
      email      TEXT    NOT NULL DEFAULT '' COLLATE NOCASE,
      phone      TEXT    NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_residents_user ON residents(user_id);

    CREATE TABLE leases (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      unit_id       INTEGER NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
      status        TEXT    NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'pending_signature', 'active', 'notice', 'ended', 'cancelled')),
      start_date    TEXT    NOT NULL ${isDate('start_date')},
      end_date      TEXT    ${isDate('end_date')},
      rent_cents    INTEGER NOT NULL CHECK (rent_cents >= 0),
      deposit_cents INTEGER NOT NULL DEFAULT 0 CHECK (deposit_cents >= 0),
      rent_due_day  INTEGER NOT NULL DEFAULT 1 CHECK (rent_due_day BETWEEN 1 AND 28),
      notes         TEXT    NOT NULL DEFAULT '',
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      CHECK (end_date IS NULL OR end_date >= start_date)
    );
    CREATE INDEX idx_leases_unit ON leases(unit_id);

    CREATE TABLE lease_residents (
      lease_id    INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      resident_id INTEGER NOT NULL REFERENCES residents(id) ON DELETE RESTRICT,
      role        TEXT    NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'co_tenant', 'occupant', 'cosigner', 'guarantor')),
      PRIMARY KEY (lease_id, resident_id)
    );
    CREATE INDEX idx_lease_residents_resident ON lease_residents(resident_id);

    CREATE TABLE vendors (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      company_name   TEXT    NOT NULL,
      trade          TEXT    NOT NULL DEFAULT 'general'
                     CHECK (trade IN ('general', 'plumbing', 'electrical', 'hvac', 'appliance', 'roofing', 'landscaping', 'cleaning', 'pest', 'painting', 'locksmith', 'other')),
      email          TEXT    NOT NULL DEFAULT '' COLLATE NOCASE,
      phone          TEXT    NOT NULL DEFAULT '',
      coi_expires_on TEXT    ${isDate('coi_expires_on')},
      w9_on_file     INTEGER NOT NULL DEFAULT 0 CHECK (w9_on_file IN (0, 1)),
      created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_vendors_user ON vendors(user_id);

    CREATE TABLE work_orders (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id  INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id      INTEGER REFERENCES units(id) ON DELETE SET NULL,
      vendor_id    INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
      title        TEXT    NOT NULL,
      description  TEXT    NOT NULL DEFAULT '',
      category     TEXT    NOT NULL DEFAULT 'general',
      priority     TEXT    NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'emergency')),
      status       TEXT    NOT NULL DEFAULT 'new'
                   CHECK (status IN ('new', 'assigned', 'in_progress', 'on_hold', 'completed', 'cancelled')),
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );
    CREATE INDEX idx_work_orders_property ON work_orders(property_id);
    CREATE INDEX idx_work_orders_vendor   ON work_orders(vendor_id);

    -- Payments are never deleted: mistakes are corrected by voiding.
    CREATE TABLE payments (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id            INTEGER NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
      amount_cents        INTEGER NOT NULL CHECK (amount_cents > 0),
      method              TEXT    NOT NULL CHECK (method IN ('ach', 'card', 'check', 'cash', 'money_order', 'other')),
      status              TEXT    NOT NULL DEFAULT 'succeeded' CHECK (status IN ('pending', 'succeeded', 'failed', 'refunded', 'voided')),
      received_on         TEXT    NOT NULL ${isDate('received_on')},
      reference           TEXT    NOT NULL DEFAULT '',
      memo                TEXT    NOT NULL DEFAULT '',
      provider            TEXT    NOT NULL DEFAULT 'manual',
      provider_payment_id TEXT,
      created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (provider, provider_payment_id)
    );
    CREATE INDEX idx_payments_lease ON payments(lease_id);
    CREATE TRIGGER payments_no_delete BEFORE DELETE ON payments
    BEGIN SELECT RAISE(ABORT, 'payments cannot be deleted; void them instead'); END;

    CREATE TABLE documents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type   TEXT    NOT NULL CHECK (entity_type IN ('property', 'unit', 'lease', 'resident', 'owner', 'vendor', 'work_order')),
      entity_id     INTEGER NOT NULL,
      title         TEXT    NOT NULL,
      visibility    TEXT    NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal', 'shared')),
      storage_name  TEXT    NOT NULL UNIQUE,
      original_name TEXT    NOT NULL,
      mime_type     TEXT    NOT NULL,
      size_bytes    INTEGER NOT NULL CHECK (size_bytes >= 0),
      sha256        TEXT    NOT NULL,
      uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_documents_entity ON documents(entity_type, entity_id);

    -- Optional link from a public listing to the managed unit it advertises.
    ALTER TABLE listings ADD COLUMN unit_id INTEGER REFERENCES units(id) ON DELETE SET NULL;

    CREATE TABLE audit_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      at            TEXT    NOT NULL,
      actor_user_id INTEGER,
      ip            TEXT,
      request_id    TEXT,
      action        TEXT    NOT NULL CHECK (action IN ('create', 'update', 'delete')),
      entity_type   TEXT    NOT NULL,
      entity_id     TEXT    NOT NULL,
      before_json   TEXT,
      after_json    TEXT,
      prev_hash     TEXT,
      hash          TEXT    NOT NULL
    );
    CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
    CREATE INDEX idx_audit_actor  ON audit_log(actor_user_id);
    CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
    CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  `);

  // Financial, lease and listing records.
  for (const table of AUDITED_TABLES) createAuditTriggers(db, table);
};

module.exports.AUDITED_TABLES = AUDITED_TABLES;
