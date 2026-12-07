'use strict';
// Multi-user support.
//  - users table (id, email, display name, created timestamp, role)
//  - every private record gets an owner_id
//  - existing listings and inquiries are assigned to a default owner account
//    so nothing is lost. The default owner is an admin; set DEFAULT_OWNER_EMAIL
//    to your Google email and you take over that account on first sign-in.

module.exports = function up(db, { defaultOwnerEmail }) {
  db.exec(`
    CREATE TABLE users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      email        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT    NOT NULL,
      role         TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
      google_sub   TEXT    UNIQUE,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE app_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE user_settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      theme   TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark'))
    );

    CREATE TABLE saved_listings (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, listing_id)
    );

    CREATE TABLE saved_searches (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name       TEXT    NOT NULL,
      query      TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_saved_searches_user ON saved_searches(user_id);

    CREATE TABLE sessions (
      id_hash    TEXT    PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT    NOT NULL
    );
    CREATE INDEX idx_sessions_user ON sessions(user_id);

    CREATE TABLE oauth_states (
      state         TEXT PRIMARY KEY,
      nonce         TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      return_to     TEXT NOT NULL DEFAULT '/',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- SQLite cannot add a NOT NULL foreign-key column; the app always sets it,
    -- and the backfill below leaves no NULLs behind.
    ALTER TABLE listings  ADD COLUMN owner_id       INTEGER REFERENCES users(id);
    ALTER TABLE inquiries ADD COLUMN owner_id       INTEGER REFERENCES users(id);
    ALTER TABLE inquiries ADD COLUMN sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
    CREATE INDEX idx_listings_owner  ON listings(owner_id);
    CREATE INDEX idx_inquiries_owner ON inquiries(owner_id);
  `);

  const email = (defaultOwnerEmail || 'owner@localhost').trim().toLowerCase();
  const owner = db
    .prepare("INSERT INTO users (email, display_name, role) VALUES (?, 'Site owner', 'admin') RETURNING id")
    .get(email);
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('default_owner_id', ?)").run(String(owner.id));
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(owner.id);

  db.prepare('UPDATE listings SET owner_id = ? WHERE owner_id IS NULL').run(owner.id);
  // An inquiry belongs to whoever owns the listing it is about.
  db.prepare(
    `UPDATE inquiries SET owner_id = COALESCE(
       (SELECT owner_id FROM listings WHERE listings.id = inquiries.listing_id), ?)
     WHERE owner_id IS NULL`
  ).run(owner.id);
};
