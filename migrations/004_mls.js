'use strict';
// MLS listings integration.
//
// Purely additive. MLS data lives in its own tables (mls_*) and is never
// written into our own listings, properties or units. The only connection is
// an optional link (mls_listings.linked_property_id / linked_unit_id) that
// staff set by hand; the sync never touches those two columns.
//
// Credentials are never stored here: they come from environment variables.

const isTs = (col) => `CHECK (${col} IS NULL OR ${col} = strftime('%Y-%m-%dT%H:%M:%SZ', ${col}))`;
const isDate = (col) => `CHECK (${col} IS NULL OR ${col} = date(${col}))`;

const STATUSES = "'coming_soon','active','pending','under_contract','sold','withdrawn','expired','unknown'";

module.exports = function up(db) {
  db.exec(`
    -- One row per configured feed (board / aggregator dataset).
    CREATE TABLE mls_feeds (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      key                  TEXT    NOT NULL UNIQUE CHECK (key GLOB '[a-z0-9_]*' AND length(key) BETWEEN 1 AND 40),
      name                 TEXT    NOT NULL,
      provider             TEXT    NOT NULL,
      board                TEXT    NOT NULL,
      enabled              INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      cursor_ts            TEXT    ${isTs('cursor_ts')},
      cursor_key           TEXT,
      last_attempt_at      TEXT,
      last_success_at      TEXT,
      last_full_sync_at    TEXT,
      next_attempt_at      TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_error           TEXT,
      lock_until           TEXT,
      full_sync_requested  INTEGER NOT NULL DEFAULT 0 CHECK (full_sync_requested IN (0, 1)),
      created_at           TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE mls_listings (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id                  INTEGER NOT NULL REFERENCES mls_feeds(id) ON DELETE CASCADE,
      listing_key              TEXT    NOT NULL,
      listing_id               TEXT,
      status                   TEXT    NOT NULL CHECK (status IN (${STATUSES})),
      mls_status               TEXT,
      list_price_cents         INTEGER CHECK (list_price_cents IS NULL OR list_price_cents >= 0),
      original_list_price_cents INTEGER,
      close_price_cents        INTEGER CHECK (close_price_cents IS NULL OR close_price_cents >= 0),
      property_type            TEXT,
      property_subtype         TEXT,
      bedrooms                 INTEGER,
      bathrooms                REAL,
      living_area_sqft         INTEGER,
      lot_size_sqft            INTEGER,
      year_built               INTEGER,
      address                  TEXT,
      unit_number              TEXT,
      city                     TEXT,
      state                    TEXT,
      postal_code              TEXT,
      latitude                 REAL,
      longitude                REAL,
      remarks                  TEXT,
      virtual_tour_url         TEXT,
      list_agent_name          TEXT,
      list_office_name         TEXT,
      list_date                TEXT    ${isDate('list_date')},
      close_date               TEXT    ${isDate('close_date')},
      days_on_market           INTEGER,
      idx_display              INTEGER NOT NULL DEFAULT 1 CHECK (idx_display IN (0, 1)),
      address_display          INTEGER NOT NULL DEFAULT 1 CHECK (address_display IN (0, 1)),
      modification_ts          TEXT    NOT NULL ${isTs('modification_ts')},
      photos_ts                TEXT,
      raw_json                 TEXT    NOT NULL,
      first_seen_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      last_seen_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      seen_run_id              INTEGER,
      -- Set by staff, never by the sync.
      linked_property_id       INTEGER REFERENCES properties(id) ON DELETE SET NULL,
      linked_unit_id           INTEGER REFERENCES units(id) ON DELETE SET NULL,
      UNIQUE (feed_id, listing_key)
    );
    CREATE INDEX idx_mls_listings_search ON mls_listings(status, city, list_price_cents);
    CREATE INDEX idx_mls_listings_postal ON mls_listings(postal_code);
    CREATE INDEX idx_mls_listings_close  ON mls_listings(status, close_date);
    CREATE INDEX idx_mls_listings_first  ON mls_listings(first_seen_at);

    -- Every status or price change the sync observes (for DOM and price history).
    CREATE TABLE mls_status_history (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      mls_listing_id   INTEGER NOT NULL REFERENCES mls_listings(id) ON DELETE CASCADE,
      at               TEXT    NOT NULL,
      status           TEXT    NOT NULL,
      list_price_cents INTEGER,
      change           TEXT    NOT NULL CHECK (change IN ('new', 'status', 'price', 'status_price'))
    );
    CREATE INDEX idx_mls_history_listing ON mls_status_history(mls_listing_id, at);

    CREATE TABLE mls_media (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      mls_listing_id INTEGER NOT NULL REFERENCES mls_listings(id) ON DELETE CASCADE,
      media_key      TEXT    NOT NULL,
      position       INTEGER NOT NULL DEFAULT 0,
      source_url     TEXT    NOT NULL,
      caption        TEXT,
      modified_ts    TEXT,
      file_name      TEXT,
      thumb_name     TEXT,
      fetched_at     TEXT,
      fetch_error    TEXT,
      fetch_attempts INTEGER NOT NULL DEFAULT 0,
      UNIQUE (mls_listing_id, media_key)
    );
    CREATE INDEX idx_mls_media_pending ON mls_media(fetched_at, fetch_attempts);

    CREATE TABLE mls_open_houses (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      mls_listing_id INTEGER NOT NULL REFERENCES mls_listings(id) ON DELETE CASCADE,
      open_house_key TEXT    NOT NULL,
      starts_at      TEXT    NOT NULL,
      ends_at        TEXT,
      remarks        TEXT,
      UNIQUE (mls_listing_id, open_house_key)
    );

    CREATE TABLE mls_sync_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id       INTEGER NOT NULL REFERENCES mls_feeds(id) ON DELETE CASCADE,
      mode          TEXT    NOT NULL CHECK (mode IN ('incremental', 'full')),
      trigger       TEXT    NOT NULL CHECK (trigger IN ('schedule', 'manual', 'webhook', 'cli', 'test')),
      status        TEXT    NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'failed')),
      started_at    TEXT    NOT NULL,
      finished_at   TEXT,
      fetched       INTEGER NOT NULL DEFAULT 0,
      created       INTEGER NOT NULL DEFAULT 0,
      updated       INTEGER NOT NULL DEFAULT 0,
      unchanged     INTEGER NOT NULL DEFAULT 0,
      removed       INTEGER NOT NULL DEFAULT 0,
      skipped       INTEGER NOT NULL DEFAULT 0,
      photos_cached INTEGER NOT NULL DEFAULT 0,
      error_class   TEXT,
      error_message TEXT,
      cursor_before TEXT,
      cursor_after  TEXT
    );
    CREATE INDEX idx_mls_runs_feed ON mls_sync_runs(feed_id, id);

    -- Compliance: who looked at or searched MLS data.
    CREATE TABLE mls_access_log (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ip             TEXT,
      channel        TEXT    NOT NULL CHECK (channel IN ('web', 'api', 'workspace')),
      action         TEXT    NOT NULL CHECK (action IN ('search', 'view', 'market', 'comps', 'export')),
      mls_listing_id INTEGER,
      result_count   INTEGER
    );
    CREATE INDEX idx_mls_access_at ON mls_access_log(at);

    CREATE TABLE mls_saved_searches (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name            TEXT    NOT NULL,
      criteria_json   TEXT    NOT NULL,
      alert           TEXT    NOT NULL DEFAULT 'daily' CHECK (alert IN ('none', 'instant', 'daily')),
      last_checked_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      -- Highest mls_listings.id already considered: anything above it is new.
      last_listing_id INTEGER NOT NULL DEFAULT 0,
      new_matches     INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_mls_saved_user ON mls_saved_searches(user_id);

    -- Outgoing email. Delivered by the configured mail provider; with none
    -- configured, messages stay here and show up in the app.
    CREATE TABLE email_outbox (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      to_email   TEXT    NOT NULL,
      kind       TEXT    NOT NULL,
      subject    TEXT    NOT NULL,
      body_text  TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      sent_at    TEXT,
      error      TEXT
    );
    CREATE INDEX idx_email_outbox_pending ON email_outbox(sent_at);
  `);
};
