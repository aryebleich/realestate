'use strict';
// Custom staff roles: each staff member (anyone with the property_manager
// grant) can be given a role that limits which sections they see and change.
//
// Additive: two new tables. Staff with no role row keep the built-in
// "Property manager" role, so existing accounts keep working. The built-in
// roles are inserted here and can be copied, not deleted.
const { BUILT_IN } = require('../lib/roles');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE staff_roles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      key         TEXT    UNIQUE,
      name        TEXT    NOT NULL UNIQUE,
      description TEXT    NOT NULL DEFAULT '',
      permissions TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(permissions)),
      built_in    INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE user_staff_roles (
      user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      role_id        INTEGER NOT NULL REFERENCES staff_roles(id) ON DELETE RESTRICT,
      all_properties INTEGER NOT NULL DEFAULT 0 CHECK (all_properties IN (0, 1)),
      assigned_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      assigned_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_user_staff_roles_role ON user_staff_roles(role_id);
  `);
  const ins = db.prepare('INSERT INTO staff_roles (key, name, description, permissions, built_in) VALUES (?, ?, ?, ?, 1)');
  for (const r of BUILT_IN) ins.run(r.key, r.name, r.description, JSON.stringify(r.permissions));
};
