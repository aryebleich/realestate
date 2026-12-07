'use strict';
// Operations platform: accounting, leasing, communication, maintenance,
// marketing, reporting, AI and integrations.
//
// Purely additive: new tables, and new optional columns on properties,
// work_orders and listing_images. No existing column, row or rule changes.
// Existing succeeded payments are posted to the new ledger (cash basis:
// cash / rent income), so reports cover history from day one.

const { createAuditTriggers } = require('../lib/audit');

const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;
const isMonth = (col) => `CHECK (${col} IS NULL OR (length(${col}) = 7 AND date(${col} || '-01') IS NOT NULL))`;
const money = (col, { nullable = false, positive = false } = {}) =>
  `${col} INTEGER ${nullable ? '' : 'NOT NULL'} CHECK (${col} IS NULL OR ${col} ${positive ? '>' : '>='} 0)`;

// Chart of accounts. system_key lets code find an account whatever it is renamed to.
const ACCOUNTS = [
  ['1000', 'Operating cash', 'asset', 'cash', 0],
  ['1050', 'Undeposited funds', 'asset', 'undeposited', 0],
  ['1100', 'Accounts receivable', 'asset', 'ar', 0],
  ['2000', 'Accounts payable', 'liability', 'ap', 0],
  ['2100', 'Security deposits held', 'liability', 'deposits', 0],
  ['2200', 'Prepaid rent', 'liability', 'prepaid', 0],
  ['3000', 'Owner equity', 'equity', 'equity', 0],
  ['3100', 'Owner distributions', 'equity', 'distributions', 0],
  ['4000', 'Rent income', 'income', 'rent', 0],
  ['4100', 'Late fee income', 'income', 'late_fee', 0],
  ['4200', 'Utility reimbursement', 'income', 'utility', 0],
  ['4300', 'Other income', 'income', 'other_income', 0],
  ['5000', 'Repairs and maintenance', 'expense', 'repairs', 1],
  ['5050', 'Turnover and cleaning', 'expense', 'turnover', 1],
  ['5100', 'Utilities', 'expense', 'utilities', 0],
  ['5200', 'Management fees', 'expense', 'mgmt_fees', 0],
  ['5300', 'Insurance', 'expense', 'insurance', 0],
  ['5400', 'Property taxes', 'expense', 'taxes', 0],
  ['5500', 'Landscaping and grounds', 'expense', 'grounds', 1],
  ['5600', 'Marketing and advertising', 'expense', 'marketing', 0],
  ['5700', 'Legal and professional', 'expense', 'professional', 0],
  ['5900', 'Other expenses', 'expense', 'other_expense', 0],
  ['6000', 'Capital improvements', 'expense', 'capex', 0],
];

const LEASE_TEMPLATE = `RESIDENTIAL LEASE AGREEMENT

This lease is made on {{today}} between {{owner_names}} ("Landlord"), managed by {{site_name}}, and {{resident_names}} ("Resident").

1. PREMISES. Unit {{unit_number}} at {{property_name}}, {{property_address}}.
2. TERM. From {{start_date}} to {{end_date}}.
3. RENT. {{rent}} per month, due on day {{rent_due_day}} of each month.
4. LATE FEE. Rent not received within {{grace_days}} days of the due date incurs a late fee of {{late_fee}}, where permitted by law.
5. SECURITY DEPOSIT. {{deposit}}, held and returned as required by law.
6. MAINTENANCE. Resident reports repairs through the resident portal. Landlord keeps the premises fit to live in.
7. INSURANCE. Resident is encouraged to carry renters insurance.
8. ENTIRE AGREEMENT. This document and any signed addenda are the whole agreement.

{{notes}}

Review this lease with a lawyer of your choice. This template must be reviewed for compliance with the laws where the property is located before use.`;

module.exports = function up(db) {
  db.exec(`
    -- ===== Portfolio settings =====
    ALTER TABLE properties ADD COLUMN portfolio TEXT NOT NULL DEFAULT '';
    ALTER TABLE properties ADD COLUMN management_fee_pct REAL NOT NULL DEFAULT 0 CHECK (management_fee_pct BETWEEN 0 AND 100);
    ALTER TABLE properties ADD COLUMN late_fee_grace_days INTEGER NOT NULL DEFAULT 5 CHECK (late_fee_grace_days BETWEEN 0 AND 60);
    ALTER TABLE properties ADD COLUMN late_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_cents >= 0);
    ALTER TABLE properties ADD COLUMN late_fee_pct REAL NOT NULL DEFAULT 0 CHECK (late_fee_pct BETWEEN 0 AND 100);
    ALTER TABLE properties ADD COLUMN reserve_cents INTEGER NOT NULL DEFAULT 0 CHECK (reserve_cents >= 0);

    -- ===== Accounting (double entry) =====
    CREATE TABLE gl_accounts (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      code           TEXT    NOT NULL UNIQUE,
      name           TEXT    NOT NULL,
      type           TEXT    NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
      system_key     TEXT    UNIQUE,
      is_maintenance INTEGER NOT NULL DEFAULT 0 CHECK (is_maintenance IN (0, 1)),
      active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- Entries are append-only: corrections are reversing entries.
    CREATE TABLE journal_entries (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_date   TEXT    NOT NULL ${isDate('entry_date')},
      memo         TEXT    NOT NULL DEFAULT '',
      source_type  TEXT    NOT NULL,
      source_id    INTEGER,
      property_id  INTEGER REFERENCES properties(id) ON DELETE RESTRICT,
      reverses_id  INTEGER REFERENCES journal_entries(id),
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_je_source ON journal_entries(source_type, source_id);
    CREATE INDEX idx_je_date ON journal_entries(entry_date);
    CREATE TABLE journal_lines (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id     INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
      account_id   INTEGER NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
      property_id  INTEGER REFERENCES properties(id) ON DELETE RESTRICT,
      lease_id     INTEGER REFERENCES leases(id) ON DELETE RESTRICT,
      vendor_id    INTEGER REFERENCES vendors(id) ON DELETE RESTRICT,
      debit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
      credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
      memo         TEXT    NOT NULL DEFAULT '',
      CHECK ((debit_cents > 0) != (credit_cents > 0))
    );
    CREATE INDEX idx_jl_entry ON journal_lines(entry_id);
    CREATE INDEX idx_jl_account ON journal_lines(account_id, property_id);
    CREATE INDEX idx_jl_lease ON journal_lines(lease_id);
    CREATE TRIGGER journal_entries_no_update BEFORE UPDATE ON journal_entries BEGIN SELECT RAISE(ABORT, 'journal entries cannot be changed; post a reversing entry'); END;
    CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries BEGIN SELECT RAISE(ABORT, 'journal entries cannot be deleted; post a reversing entry'); END;
    CREATE TRIGGER journal_lines_no_update BEFORE UPDATE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines cannot be changed'); END;
    CREATE TRIGGER journal_lines_no_delete BEFORE DELETE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines cannot be deleted'); END;

    -- Receivables: what a lease owes.
    CREATE TABLE charges (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id        INTEGER NOT NULL REFERENCES leases(id) ON DELETE RESTRICT,
      kind            TEXT    NOT NULL CHECK (kind IN ('rent', 'late_fee', 'deposit', 'utility', 'fee', 'other')),
      account_id      INTEGER NOT NULL REFERENCES gl_accounts(id),
      description     TEXT    NOT NULL DEFAULT '',
      amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
      due_date        TEXT    NOT NULL ${isDate('due_date')},
      period          TEXT    ${isMonth('period')},
      status          TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
      parent_charge_id INTEGER REFERENCES charges(id),
      voided_at       TEXT,
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_charges_lease ON charges(lease_id, status);
    CREATE INDEX idx_charges_due ON charges(status, due_date);
    -- One rent charge per lease per month, one late fee per charge.
    CREATE UNIQUE INDEX uq_charges_rent_period ON charges(lease_id, period) WHERE kind = 'rent' AND status != 'void';
    CREATE UNIQUE INDEX uq_charges_late_fee ON charges(parent_charge_id) WHERE kind = 'late_fee' AND status != 'void';
    CREATE TRIGGER charges_no_delete BEFORE DELETE ON charges BEGIN SELECT RAISE(ABORT, 'charges cannot be deleted; void them instead'); END;

    CREATE TABLE payment_allocations (
      payment_id   INTEGER NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
      charge_id    INTEGER NOT NULL REFERENCES charges(id) ON DELETE RESTRICT,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (payment_id, charge_id)
    );
    CREATE INDEX idx_alloc_charge ON payment_allocations(charge_id);

    -- Online payments started by residents (card / bank via the payment provider).
    CREATE TABLE payment_intents (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id            INTEGER NOT NULL REFERENCES leases(id),
      user_id             INTEGER REFERENCES users(id) ON DELETE SET NULL,
      amount_cents        INTEGER NOT NULL CHECK (amount_cents > 0),
      provider            TEXT    NOT NULL,
      provider_session_id TEXT    UNIQUE,
      status              TEXT    NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'completed', 'expired', 'failed')),
      payment_id          INTEGER REFERENCES payments(id),
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- Payables.
    CREATE TABLE projects (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id  INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      name         TEXT    NOT NULL,
      description  TEXT    NOT NULL DEFAULT '',
      ${money('budget_cents', { nullable: true })},
      status       TEXT    NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'done', 'cancelled')),
      start_on     TEXT    ${isDate('start_on')},
      end_on       TEXT    ${isDate('end_on')},
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE bills (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id       INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
      vendor_id         INTEGER REFERENCES vendors(id) ON DELETE RESTRICT,
      work_order_id     INTEGER REFERENCES work_orders(id) ON DELETE SET NULL,
      project_id        INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      account_id        INTEGER NOT NULL REFERENCES gl_accounts(id),
      invoice_number    TEXT    NOT NULL DEFAULT '',
      bill_date         TEXT    NOT NULL ${isDate('bill_date')},
      due_date          TEXT    ${isDate('due_date')},
      amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
      description       TEXT    NOT NULL DEFAULT '',
      status            TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'paid', 'void')),
      approved_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at       TEXT,
      paid_on           TEXT    ${isDate('paid_on')},
      payment_method    TEXT    CHECK (payment_method IS NULL OR payment_method IN ('ach', 'check', 'card', 'wire', 'cash', 'other')),
      payment_reference TEXT    NOT NULL DEFAULT '',
      source            TEXT    NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'vendor_portal', 'ai_extract', 'recurring')),
      attachment_id     INTEGER,
      created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_bills_property ON bills(property_id, status);
    CREATE INDEX idx_bills_vendor ON bills(vendor_id);
    CREATE TRIGGER bills_no_delete BEFORE DELETE ON bills WHEN OLD.status NOT IN ('draft') BEGIN SELECT RAISE(ABORT, 'only draft bills can be deleted; void it instead'); END;

    -- Banking and reconciliation.
    CREATE TABLE bank_accounts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT    NOT NULL,
      institution   TEXT    NOT NULL DEFAULT '',
      last4         TEXT    NOT NULL DEFAULT '' CHECK (last4 = '' OR (length(last4) = 4 AND last4 GLOB '[0-9][0-9][0-9][0-9]')),
      property_id   INTEGER REFERENCES properties(id) ON DELETE RESTRICT,
      gl_account_id INTEGER NOT NULL REFERENCES gl_accounts(id),
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE reconciliations (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id         INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      statement_date          TEXT    NOT NULL ${isDate('statement_date')},
      statement_balance_cents INTEGER NOT NULL,
      cleared_balance_cents   INTEGER,
      status                  TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      closed_by               INTEGER REFERENCES users(id) ON DELETE SET NULL,
      closed_at               TEXT,
      created_at              TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE bank_transactions (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_account_id   INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
      posted_on         TEXT    NOT NULL ${isDate('posted_on')},
      description       TEXT    NOT NULL DEFAULT '',
      amount_cents      INTEGER NOT NULL CHECK (amount_cents != 0),
      reference         TEXT    NOT NULL DEFAULT '',
      fingerprint       TEXT    NOT NULL,
      status            TEXT    NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'matched', 'ignored')),
      match_type        TEXT    CHECK (match_type IS NULL OR match_type IN ('payment', 'bill', 'journal')),
      match_id          INTEGER,
      reconciliation_id INTEGER REFERENCES reconciliations(id),
      imported_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (bank_account_id, fingerprint)
    );
    CREATE INDEX idx_bank_tx_status ON bank_transactions(bank_account_id, status);

    CREATE TABLE budgets (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id  INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      account_id   INTEGER NOT NULL REFERENCES gl_accounts(id),
      period       TEXT    NOT NULL ${isMonth('period')},
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (property_id, account_id, period)
    );

    -- ===== Files for the new modules (applications, invoices, inspections, …) =====
    CREATE TABLE attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type   TEXT    NOT NULL,
      entity_id     INTEGER NOT NULL,
      title         TEXT    NOT NULL DEFAULT '',
      visibility    TEXT    NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal', 'shared')),
      storage_name  TEXT    NOT NULL UNIQUE,
      original_name TEXT    NOT NULL,
      mime_type     TEXT    NOT NULL,
      size_bytes    INTEGER NOT NULL CHECK (size_bytes >= 0),
      sha256        TEXT    NOT NULL,
      uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_attachments_entity ON attachments(entity_type, entity_id);

    -- ===== Leasing =====
    CREATE TABLE prospects (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id      INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id          INTEGER REFERENCES units(id) ON DELETE SET NULL,
      listing_id       INTEGER REFERENCES listings(id) ON DELETE SET NULL,
      first_name       TEXT    NOT NULL,
      last_name        TEXT    NOT NULL DEFAULT '',
      email            TEXT    NOT NULL DEFAULT '' COLLATE NOCASE,
      phone            TEXT    NOT NULL DEFAULT '',
      source           TEXT    NOT NULL DEFAULT 'website' CHECK (source IN ('website', 'ils', 'chat', 'phone', 'walk_in', 'referral', 'social', 'other')),
      stage            TEXT    NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'contacted', 'tour_scheduled', 'toured', 'applied', 'approved', 'leased', 'lost')),
      desired_move_in  TEXT    ${isDate('desired_move_in')},
      ${money('budget_cents', { nullable: true })},
      bedrooms         INTEGER,
      notes            TEXT    NOT NULL DEFAULT '',
      lost_reason      TEXT    NOT NULL DEFAULT '',
      assigned_to      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      tour_at          TEXT,
      last_activity_at TEXT,
      created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_prospects_property ON prospects(property_id, stage);
    CREATE TABLE prospect_activities (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
      kind        TEXT    NOT NULL CHECK (kind IN ('note', 'call', 'email', 'sms', 'tour', 'stage', 'application', 'chat', 'system')),
      body        TEXT    NOT NULL DEFAULT '',
      user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      at          TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_prospect_activity ON prospect_activities(prospect_id, at);

    CREATE TABLE screening_policies (
      property_id              INTEGER PRIMARY KEY REFERENCES properties(id) ON DELETE CASCADE,
      income_multiple          REAL    NOT NULL DEFAULT 3 CHECK (income_multiple BETWEEN 0 AND 10),
      min_credit_score         INTEGER CHECK (min_credit_score IS NULL OR min_credit_score BETWEEN 300 AND 850),
      eviction_lookback_years  INTEGER CHECK (eviction_lookback_years IS NULL OR eviction_lookback_years BETWEEN 0 AND 10),
      application_fee_cents    INTEGER NOT NULL DEFAULT 0 CHECK (application_fee_cents >= 0),
      criteria_text            TEXT    NOT NULL DEFAULT '',
      updated_at               TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE applications (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id            INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id                INTEGER REFERENCES units(id) ON DELETE SET NULL,
      prospect_id            INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
      status                 TEXT    NOT NULL DEFAULT 'submitted'
                             CHECK (status IN ('submitted', 'screening', 'review', 'approved', 'denied', 'withdrawn', 'converted')),
      first_name             TEXT    NOT NULL,
      last_name              TEXT    NOT NULL,
      email                  TEXT    NOT NULL COLLATE NOCASE,
      phone                  TEXT    NOT NULL DEFAULT '',
      current_address        TEXT    NOT NULL DEFAULT '',
      employer               TEXT    NOT NULL DEFAULT '',
      ${money('monthly_income_cents', { nullable: true })},
      requested_move_in      TEXT    ${isDate('requested_move_in')},
      occupants              INTEGER NOT NULL DEFAULT 1 CHECK (occupants BETWEEN 1 AND 20),
      pets                   TEXT    NOT NULL DEFAULT '',
      details_json           TEXT    NOT NULL DEFAULT '{}',
      screening_status       TEXT    NOT NULL DEFAULT 'not_started' CHECK (screening_status IN ('not_started', 'requested', 'completed', 'manual')),
      screening_provider     TEXT,
      screening_json         TEXT,
      evaluation_json        TEXT,
      decision_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decision_at            TEXT,
      decision_reason        TEXT    NOT NULL DEFAULT '',
      adverse_action_at      TEXT,
      lease_id               INTEGER REFERENCES leases(id) ON DELETE SET NULL,
      consent_at             TEXT    NOT NULL,
      consent_ip             TEXT,
      access_token_hash      TEXT    NOT NULL UNIQUE,
      created_at             TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_applications_property ON applications(property_id, status);

    CREATE TABLE lease_templates (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT    NOT NULL,
      body       TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- Electronic signatures: what was signed (by hash), by whom, when and from where.
    CREATE TABLE signature_requests (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type     TEXT    NOT NULL CHECK (entity_type IN ('lease', 'other')),
      entity_id       INTEGER NOT NULL,
      title           TEXT    NOT NULL,
      document_text   TEXT    NOT NULL,
      document_sha256 TEXT    NOT NULL,
      status          TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'voided')),
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      completed_at    TEXT
    );
    CREATE TABLE signature_signers (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id   INTEGER NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
      name         TEXT    NOT NULL,
      email        TEXT    NOT NULL COLLATE NOCASE,
      role         TEXT    NOT NULL DEFAULT 'resident' CHECK (role IN ('resident', 'landlord', 'cosigner', 'other')),
      token_hash   TEXT    NOT NULL UNIQUE,
      viewed_at    TEXT,
      consent_at   TEXT,
      signed_at    TEXT,
      signed_name  TEXT,
      ip           TEXT,
      user_agent   TEXT
    );
    CREATE INDEX idx_signers_request ON signature_signers(request_id);

    CREATE TABLE insurance_policies (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id        INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
      carrier         TEXT    NOT NULL,
      policy_number   TEXT    NOT NULL DEFAULT '',
      ${money('liability_cents', { nullable: true })},
      starts_on       TEXT    ${isDate('starts_on')},
      expires_on      TEXT    NOT NULL ${isDate('expires_on')},
      verified        INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- ===== Communication =====
    CREATE TABLE message_threads (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      subject         TEXT    NOT NULL,
      property_id     INTEGER REFERENCES properties(id) ON DELETE SET NULL,
      work_order_id   INTEGER REFERENCES work_orders(id) ON DELETE SET NULL,
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      last_message_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE thread_participants (
      thread_id    INTEGER NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      last_read_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, user_id)
    );
    CREATE INDEX idx_participants_user ON thread_participants(user_id);
    CREATE TABLE messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id  INTEGER NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
      sender_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body       TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_messages_thread ON messages(thread_id, id);
    CREATE TABLE notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind       TEXT    NOT NULL,
      title      TEXT    NOT NULL,
      body       TEXT    NOT NULL DEFAULT '',
      link       TEXT    NOT NULL DEFAULT '',
      dedupe_key TEXT,
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      read_at    TEXT
    );
    CREATE INDEX idx_notifications_user ON notifications(user_id, read_at);
    CREATE UNIQUE INDEX uq_notifications_dedupe ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE TABLE announcements (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id  INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      title        TEXT    NOT NULL,
      body         TEXT    NOT NULL,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- ===== Maintenance =====
    ALTER TABLE work_orders ADD COLUMN scheduled_for TEXT;
    ALTER TABLE work_orders ADD COLUMN due_by TEXT ${isDate('due_by')};
    ALTER TABLE work_orders ADD COLUMN asset_id INTEGER;
    ALTER TABLE work_orders ADD COLUMN source TEXT NOT NULL DEFAULT 'staff';

    CREATE TABLE work_order_triage (
      work_order_id INTEGER PRIMARY KEY REFERENCES work_orders(id) ON DELETE CASCADE,
      category      TEXT    NOT NULL,
      priority      TEXT    NOT NULL,
      vendor_id     INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
      confidence    REAL    NOT NULL DEFAULT 0,
      reasons_json  TEXT    NOT NULL DEFAULT '[]',
      method        TEXT    NOT NULL CHECK (method IN ('rules', 'ai')),
      decision      TEXT    NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'accepted', 'dismissed')),
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE assets (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id         INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id             INTEGER REFERENCES units(id) ON DELETE SET NULL,
      kind                TEXT    NOT NULL DEFAULT 'other'
                          CHECK (kind IN ('hvac', 'water_heater', 'boiler', 'elevator', 'roof', 'appliance', 'plumbing', 'electrical', 'fire_safety', 'other')),
      name                TEXT    NOT NULL,
      make                TEXT    NOT NULL DEFAULT '',
      model               TEXT    NOT NULL DEFAULT '',
      serial              TEXT    NOT NULL DEFAULT '',
      installed_on        TEXT    ${isDate('installed_on')},
      expected_life_years REAL    CHECK (expected_life_years IS NULL OR expected_life_years > 0),
      last_service_on     TEXT    ${isDate('last_service_on')},
      ${money('replacement_cost_cents', { nullable: true })},
      notes               TEXT    NOT NULL DEFAULT '',
      created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE pm_schedules (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id       INTEGER REFERENCES units(id) ON DELETE SET NULL,
      asset_id      INTEGER REFERENCES assets(id) ON DELETE SET NULL,
      vendor_id     INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
      title         TEXT    NOT NULL,
      description   TEXT    NOT NULL DEFAULT '',
      category      TEXT    NOT NULL DEFAULT 'general',
      interval_days INTEGER NOT NULL CHECK (interval_days BETWEEN 1 AND 3650),
      next_due_on   TEXT    NOT NULL ${isDate('next_due_on')},
      lead_days     INTEGER NOT NULL DEFAULT 7 CHECK (lead_days BETWEEN 0 AND 90),
      active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE inspections (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id       INTEGER REFERENCES units(id) ON DELETE SET NULL,
      kind          TEXT    NOT NULL DEFAULT 'routine' CHECK (kind IN ('move_in', 'move_out', 'routine', 'annual', 'safety')),
      scheduled_on  TEXT    NOT NULL ${isDate('scheduled_on')},
      completed_on  TEXT    ${isDate('completed_on')},
      status        TEXT    NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in_progress', 'completed', 'cancelled')),
      inspector     TEXT    NOT NULL DEFAULT '',
      summary       TEXT    NOT NULL DEFAULT '',
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE inspection_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      inspection_id INTEGER NOT NULL REFERENCES inspections(id) ON DELETE CASCADE,
      area          TEXT    NOT NULL,
      item          TEXT    NOT NULL,
      condition     TEXT    NOT NULL DEFAULT 'na' CHECK (condition IN ('good', 'fair', 'poor', 'damaged', 'na')),
      notes         TEXT    NOT NULL DEFAULT '',
      work_order_id INTEGER REFERENCES work_orders(id) ON DELETE SET NULL,
      position      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_inspection_items ON inspection_items(inspection_id, position);
    CREATE TABLE turn_tasks (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      unit_id       INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
      title         TEXT    NOT NULL,
      status        TEXT    NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
      due_on        TEXT    ${isDate('due_on')},
      vendor_id     INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE bids (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      vendor_id     INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
      amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
      days_to_complete INTEGER CHECK (days_to_complete IS NULL OR days_to_complete >= 0),
      notes         TEXT    NOT NULL DEFAULT '',
      status        TEXT    NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'accepted', 'rejected')),
      created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- ===== Marketing =====
    ALTER TABLE listing_images ADD COLUMN tags TEXT NOT NULL DEFAULT '';
    CREATE TABLE ils_feeds (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      name             TEXT    NOT NULL,
      token_hash       TEXT    NOT NULL UNIQUE,
      token_prefix     TEXT    NOT NULL,
      created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      last_fetched_at  TEXT,
      fetch_count      INTEGER NOT NULL DEFAULT 0,
      revoked_at       TEXT
    );
    CREATE TABLE chat_sessions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash    TEXT    NOT NULL UNIQUE,
      listing_id    INTEGER REFERENCES listings(id) ON DELETE SET NULL,
      prospect_id   INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      last_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      message_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE chat_messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      role       TEXT    NOT NULL CHECK (role IN ('visitor', 'assistant', 'staff')),
      body       TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- ===== Compliance =====
    -- Rules you enter per city/state (the app cannot know local law on its own).
    CREATE TABLE jurisdiction_rules (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      jurisdiction         TEXT    NOT NULL,
      topic                TEXT    NOT NULL CHECK (topic IN ('rent_increase', 'notice', 'deposit', 'late_fee', 'screening', 'other')),
      summary              TEXT    NOT NULL,
      max_increase_pct     REAL,
      notice_days          INTEGER,
      max_deposit_months   REAL,
      late_fee_cap_pct     REAL,
      source_url           TEXT    NOT NULL DEFAULT '',
      effective_on         TEXT    ${isDate('effective_on')},
      review_by            TEXT    ${isDate('review_by')},
      created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE lease_abstracts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id     INTEGER REFERENCES leases(id) ON DELETE CASCADE,
      attachment_id INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
      data_json    TEXT    NOT NULL,
      method       TEXT    NOT NULL CHECK (method IN ('ai', 'manual')),
      reviewed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at  TEXT,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- ===== AI, insights, workflows, reports, integrations =====
    -- One row per AI call (no prompt or reply text: those may hold personal data).
    CREATE TABLE ai_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      feature       TEXT    NOT NULL,
      user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      model         TEXT,
      status        TEXT    NOT NULL CHECK (status IN ('ok', 'error', 'refused', 'disabled')),
      input_tokens  INTEGER,
      output_tokens INTEGER,
      duration_ms   INTEGER,
      error         TEXT,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_ai_runs_at ON ai_runs(created_at);

    -- Findings from scans (anomalies, predictions, compliance). Re-found items update in place.
    CREATE TABLE insights (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      kind         TEXT    NOT NULL,
      severity     TEXT    NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'high')),
      property_id  INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      entity_type  TEXT,
      entity_id    INTEGER,
      title        TEXT    NOT NULL,
      detail       TEXT    NOT NULL DEFAULT '',
      score        REAL,
      fingerprint  TEXT    NOT NULL UNIQUE,
      status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'resolved')),
      first_seen_at TEXT   NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_insights_open ON insights(status, severity);

    CREATE TABLE workflow_rules (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT    NOT NULL,
      event          TEXT    NOT NULL,
      property_id    INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      condition_json TEXT    NOT NULL DEFAULT '{}',
      action         TEXT    NOT NULL CHECK (action IN ('require_approval', 'notify', 'create_task')),
      action_json    TEXT    NOT NULL DEFAULT '{}',
      active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE approvals (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type   TEXT    NOT NULL,
      entity_id     INTEGER NOT NULL,
      property_id   INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      rule_id       INTEGER REFERENCES workflow_rules(id) ON DELETE SET NULL,
      approver_role TEXT    NOT NULL DEFAULT 'admin' CHECK (approver_role IN ('admin', 'owner', 'property_manager')),
      reason        TEXT    NOT NULL DEFAULT '',
      status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      decided_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at    TEXT,
      note          TEXT    NOT NULL DEFAULT '',
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_approvals_entity ON approvals(entity_type, entity_id);
    CREATE TABLE tasks (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      title        TEXT    NOT NULL,
      detail       TEXT    NOT NULL DEFAULT '',
      property_id  INTEGER REFERENCES properties(id) ON DELETE CASCADE,
      entity_type  TEXT,
      entity_id    INTEGER,
      assigned_to  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      due_on       TEXT    ${isDate('due_on')},
      status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );
    CREATE INDEX idx_tasks_assigned ON tasks(assigned_to, status);

    CREATE TABLE saved_reports (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name            TEXT    NOT NULL,
      definition_json TEXT    NOT NULL,
      schedule        TEXT    NOT NULL DEFAULT 'none' CHECK (schedule IN ('none', 'daily', 'weekly', 'monthly')),
      last_sent_at    TEXT,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE api_tokens (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name         TEXT    NOT NULL,
      token_hash   TEXT    NOT NULL UNIQUE,
      prefix       TEXT    NOT NULL,
      scope        TEXT    NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'write')),
      last_used_at TEXT,
      expires_at   TEXT,
      revoked_at   TEXT,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE webhook_subscriptions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      url          TEXT    NOT NULL,
      events       TEXT    NOT NULL DEFAULT '*',
      secret       TEXT    NOT NULL,
      active       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      failures     INTEGER NOT NULL DEFAULT 0,
      last_status  TEXT,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE webhook_deliveries (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      subscription_id  INTEGER NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
      event            TEXT    NOT NULL,
      payload_json     TEXT    NOT NULL,
      status           TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
      attempts         INTEGER NOT NULL DEFAULT 0,
      next_attempt_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      response_code    INTEGER,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_webhook_pending ON webhook_deliveries(status, next_attempt_at);

    CREATE TABLE job_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job         TEXT    NOT NULL,
      started_at  TEXT    NOT NULL,
      finished_at TEXT,
      status      TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
      detail      TEXT    NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_job_runs ON job_runs(job, id);

    CREATE TABLE app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const acct = db.prepare('INSERT INTO gl_accounts (code, name, type, system_key, is_maintenance) VALUES (?, ?, ?, ?, ?)');
  for (const a of ACCOUNTS) acct.run(...a);
  db.prepare('INSERT INTO lease_templates (name, body) VALUES (?, ?)').run('Standard residential lease', LEASE_TEMPLATE);

  // Starting rules (editable in the workspace): large bills need an admin's approval,
  // emergencies alert the property's managers, new applications get a review task.
  const rule = db.prepare('INSERT INTO workflow_rules (name, event, condition_json, action, action_json) VALUES (?, ?, ?, ?, ?)');
  rule.run('Bills of $1,000 or more need admin approval', 'bill.submitted', JSON.stringify({ field: 'amount_cents', op: '>=', value: 100000 }), 'require_approval', JSON.stringify({ role: 'admin' }));
  rule.run('Emergency work orders alert the managers', 'work_order.created', JSON.stringify({ field: 'priority', op: '=', value: 'emergency' }), 'notify', JSON.stringify({ role: 'property_manager', title: 'Emergency work order' }));
  rule.run('Review new rental applications within 2 days', 'application.submitted', '{}', 'create_task', JSON.stringify({ title: 'Review rental application', due_days: 2 }));

  // History: existing succeeded payments as cash receipts (cash / rent income).
  const cash = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'cash'").get().id;
  const rent = db.prepare("SELECT id FROM gl_accounts WHERE system_key = 'rent'").get().id;
  const pays = db.prepare(`SELECT p.id, p.lease_id, p.amount_cents, p.received_on, u.property_id FROM payments p
    JOIN leases l ON l.id = p.lease_id JOIN units u ON u.id = l.unit_id WHERE p.status = 'succeeded'`).all();
  const je = db.prepare("INSERT INTO journal_entries (entry_date, memo, source_type, source_id, property_id) VALUES (?, ?, 'payment', ?, ?) RETURNING id");
  const line = db.prepare('INSERT INTO journal_lines (entry_id, account_id, property_id, lease_id, debit_cents, credit_cents) VALUES (?, ?, ?, ?, ?, ?)');
  for (const p of pays) {
    const { id } = je.get(p.received_on, `Payment #${p.id} (recorded before accounting was turned on)`, p.id, p.property_id);
    line.run(id, cash, p.property_id, p.lease_id, p.amount_cents, 0);
    line.run(id, rent, p.property_id, p.lease_id, 0, p.amount_cents);
  }

  // Audit trail for the new money and decision records.
  for (const t of ['properties', 'charges', 'payment_allocations', 'bills', 'bank_transactions', 'reconciliations', 'budgets', 'applications', 'signature_signers', 'approvals']) {
    createAuditTriggers(db, t);
  }
  createAuditTriggers(db, 'listing_images');
};

module.exports.ACCOUNTS = ACCOUNTS;
