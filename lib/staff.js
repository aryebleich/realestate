'use strict';
// Team management: staff roles (built-in and custom) and who holds them.

const { db } = require('../db');
const ROLES = require('./roles');
const R = require('./resources');

const err = (status, message) => Object.assign(new Error(message), { status });

function listRoles() {
  return db.prepare(`SELECT sr.*, (SELECT COUNT(*) FROM user_staff_roles u WHERE u.role_id = sr.id) AS members
    FROM staff_roles sr ORDER BY sr.built_in DESC, sr.name`).all().map((r) => ({ ...r, permissions: ROLES.normalize(JSON.parse(r.permissions)) }));
}
const getRole = (id) => listRoles().find((r) => r.id === id) || null;

function readRoleInput(input) {
  const name = String(input.name || '').trim().slice(0, 60);
  const description = String(input.description || '').trim().slice(0, 300);
  if (!name) throw new R.ValidationError(['name: required.']);
  const perms = ROLES.normalize(Object.fromEntries(ROLES.SECTION_KEYS.map((k) => [k, input[`perm_${k}`] ?? input.permissions?.[k]])));
  return { name, description, perms };
}

function saveRole(ax, id, input) {
  if (!ax.isAdmin) throw err(403, 'Only an admin can change roles.');
  const { name, description, perms } = readRoleInput(input);
  try {
    if (!id) {
      return db.prepare('INSERT INTO staff_roles (name, description, permissions) VALUES (?, ?, ?) RETURNING id').get(name, description, JSON.stringify(perms)).id;
    }
    const role = getRole(id);
    if (!role) throw err(404, 'Role not found.');
    if (role.built_in) throw err(400, 'Built-in roles cannot be changed. Copy it to make your own version.');
    db.prepare("UPDATE staff_roles SET name = ?, description = ?, permissions = ?, updated_at = datetime('now') WHERE id = ?").run(name, description, JSON.stringify(perms), id);
    return id;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new R.ValidationError(['name: another role already has this name.']);
    throw e;
  }
}

function deleteRole(ax, id) {
  if (!ax.isAdmin) throw err(403, 'Only an admin can change roles.');
  const role = getRole(id);
  if (!role) throw err(404, 'Role not found.');
  if (role.built_in) throw err(400, 'Built-in roles cannot be deleted.');
  if (role.members) throw err(400, 'Move the people in this role to another role first.');
  db.prepare('DELETE FROM staff_roles WHERE id = ?').run(id);
}

/** Staff members: everyone with the property_manager grant. */
function listTeam() {
  const def = db.prepare('SELECT id, name FROM staff_roles WHERE key = ?').get(ROLES.DEFAULT_KEY);
  return db.prepare(`SELECT u.id, u.display_name, u.email, usr.role_id, usr.all_properties, sr.name AS role_name,
      (SELECT COUNT(*) FROM property_staff ps WHERE ps.user_id = u.id) AS properties
    FROM users u JOIN user_roles g ON g.user_id = u.id AND g.role = 'property_manager'
    LEFT JOIN user_staff_roles usr ON usr.user_id = u.id LEFT JOIN staff_roles sr ON sr.id = usr.role_id
    ORDER BY u.display_name`).all().map((m) => ({ ...m, role_id: m.role_id || def?.id, role_name: m.role_name || def?.name }));
}

/** Gives a user a staff role (and the staff grant); all_properties also assigns every property. */
function assign(ax, userId, { role_id, all_properties }) {
  if (!ax.isAdmin) throw err(403, 'Only an admin can change the team.');
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
  if (!user) throw err(404, 'User not found.');
  const role = getRole(Number(role_id));
  if (!role) throw new R.ValidationError(['role: choose a role.']);
  const allProps = all_properties === true || all_properties === '1' || all_properties === 'on' ? 1 : 0;
  db.exec('BEGIN');
  try {
    R.grantRole(userId, 'property_manager');
    db.prepare(`INSERT INTO user_staff_roles (user_id, role_id, all_properties, assigned_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET role_id = excluded.role_id, all_properties = excluded.all_properties, assigned_by = excluded.assigned_by, assigned_at = datetime('now')`)
      .run(userId, role.id, allProps, ax.userId);
    if (allProps) db.prepare('INSERT OR IGNORE INTO property_staff (property_id, user_id) SELECT id, ? FROM properties').run(userId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** Removes someone from the team: their role, staff grant and property assignments. */
function removeFromTeam(ax, userId) {
  if (!ax.isAdmin) throw err(403, 'Only an admin can change the team.');
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM user_staff_roles WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM property_staff WHERE user_id = ?').run(userId);
    R.revokeRole(userId, 'property_manager');
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { listRoles, getRole, saveRole, deleteRole, listTeam, assign, removeFromTeam };
