'use strict';
// Favorites (pages a person pins to the top of the workspace navigation) and
// workspace preferences (which role view they last chose). Additive: new tables.

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE user_favorites (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      href        TEXT    NOT NULL CHECK (length(href) BETWEEN 4 AND 300 AND substr(href, 1, 4) = '/app'),
      label       TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, href)
    );
    CREATE INDEX idx_user_favorites_user ON user_favorites(user_id, id);

    CREATE TABLE user_prefs (
      user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      workspace_view  TEXT    CHECK (workspace_view IS NULL OR workspace_view IN ('manage', 'owner', 'resident', 'vendor')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `);
};
