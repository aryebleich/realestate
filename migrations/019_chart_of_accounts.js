'use strict';
// Customizable chart of accounts: sub-accounts (parent_id), a description,
// and an audit trail for every change to an account. Additive: two nullable
// columns and audit triggers; existing accounts and codes are unchanged.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    ALTER TABLE gl_accounts ADD COLUMN parent_id INTEGER REFERENCES gl_accounts(id) ON DELETE RESTRICT;
    ALTER TABLE gl_accounts ADD COLUMN description TEXT;
    CREATE INDEX idx_gl_accounts_parent ON gl_accounts(parent_id);
  `);
  createAuditTriggers(db, 'gl_accounts');
};
