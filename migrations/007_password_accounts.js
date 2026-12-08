'use strict';
// Email + password accounts alongside Google sign-in.
//
// Additive: two optional user columns and a table of one-time tokens.
// Existing accounts all signed in through Google, which only accepts
// verified emails, so they are marked verified.
module.exports = function up(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN password_hash TEXT;
    ALTER TABLE users ADD COLUMN email_verified_at TEXT;
    ALTER TABLE users ADD COLUMN password_changed_at TEXT;
    UPDATE users SET email_verified_at = created_at WHERE google_sub IS NOT NULL;

    -- One-time links for email verification and password reset. Only a
    -- SHA-256 hash of each token is stored.
    CREATE TABLE auth_tokens (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind        TEXT    NOT NULL CHECK (kind IN ('verify_email', 'reset_password')),
      token_hash  TEXT    NOT NULL UNIQUE,
      expires_at  TEXT    NOT NULL,
      used_at     TEXT,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_auth_tokens_user ON auth_tokens(user_id, kind);
  `);
};
