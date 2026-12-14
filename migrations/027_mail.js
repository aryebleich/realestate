'use strict';
// Physical mail (lib/mail.js): letters printed and posted by a mail service
// (Lob). One row per piece: what it is about, who it goes to, the service's id
// and the latest tracking state. The letter's content is not kept here: it is
// the collection letter or the 1099 copy it points to.
const { createAuditTriggers } = require('../lib/audit');

module.exports = function up(db) {
  db.exec(`
    CREATE TABLE mail_pieces (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      source        TEXT    NOT NULL CHECK (source IN ('collection_letter', 'tax1099')),
      source_id     INTEGER NOT NULL,
      to_name       TEXT    NOT NULL,
      to_address    TEXT    NOT NULL,
      mail_type     TEXT    NOT NULL DEFAULT 'usps_first_class' CHECK (mail_type IN ('usps_first_class', 'certified')),
      provider      TEXT    NOT NULL DEFAULT 'lob',
      provider_id   TEXT,
      status        TEXT    NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'mailed', 'in_transit', 'delivered', 'returned', 'failed', 'cancelled')),
      tracking      TEXT,
      expected_on   TEXT,
      error         TEXT,
      sent_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      checked_at    TEXT,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_mail_pieces_source ON mail_pieces(source, source_id);
    CREATE INDEX idx_mail_pieces_status ON mail_pieces(status);
  `);
  createAuditTriggers(db, 'mail_pieces');
};
