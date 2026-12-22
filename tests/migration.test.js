'use strict';
// The multi-user migration must keep every existing record and hand it to the
// default owner account.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require('../lib/migrate');

function legacyDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-migrate-'));
  const db = new DatabaseSync(path.join(dir, 'realestate.db'));
  db.exec('PRAGMA foreign_keys = ON');
  // The schema exactly as the site shipped it, before migrations existed.
  db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_initial.sql'), 'utf8'));
  const add = db.prepare(
    `INSERT INTO listings (title, deal_type, property_type, price, city) VALUES (?, 'sale', 'house', ?, 'Austin')`
  );
  add.run('Old listing 1', 100000);
  add.run('Old listing 2', 200000);
  db.prepare("INSERT INTO listing_images (listing_id, filename) VALUES (1, 'a.jpg')").run();
  db.prepare("INSERT INTO inquiries (listing_id, name, email, message) VALUES (1, 'Ann', 'ann@example.com', 'Hi there')").run();
  db.prepare("INSERT INTO inquiries (listing_id, name, email, message) VALUES (NULL, 'Ben', 'ben@example.com', 'General question')").run();
  return { db, dir };
}

test('existing records are assigned to the default owner and nothing is lost', () => {
  const { db, dir } = legacyDatabase();
  const applied = migrate(db, { dataDir: dir, defaultOwnerEmail: 'Owner@Example.com' });
  assert.deepEqual(applied, ['001_initial.sql', '002_multi_user.js', '003_foundation.js', '004_mls.js', '005_listing_location.js', '006_operations.js', '007_password_accounts.js', '008_landlord_details.js', '009_staff_roles.js', '010_commercial_leases.js', '011_cam_reconciliation.js', '012_percentage_rent.js', '013_insurance_certificates.js', '014_user_favorites.js', '015_custom_fields.js', '016_work_order_media.js', '017_violations.js', '018_owner_contributions.js', '019_chart_of_accounts.js', '020_collections.js', '021_collections_letters.js', '022_autopay.js', '023_sms.js', '024_bank_feeds.js', '025_tax1099.js', '026_tax1099_delivery.js', '027_mail.js', '028_screening_agencies.js', '029_legal_entities.js', '030_loans.js', '031_property_tax_insurance.js', '032_custom_field_lists.js', '033_import_batches.js', '034_calendar_feeds.js', '035_my_events.js', '036_dashboard_prefs.js', '037_lease_renewals.js', '038_move_out_deposits.js', '039_move_ins.js', '040_move_out_notices.js', '041_entity_books.js', '042_accounting_exports.js', '043_accounting_sync.js', '044_maintenance_sla.js']);

  const owner = db.prepare('SELECT * FROM users').get();
  assert.equal(owner.email, 'owner@example.com');
  assert.equal(owner.role, 'admin');
  assert.equal(Number(db.prepare("SELECT value FROM app_meta WHERE key = 'default_owner_id'").get().value), owner.id);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM listings').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM listings WHERE owner_id = ?').get(owner.id).n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM listing_images').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inquiries WHERE owner_id = ?').get(owner.id).n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM listings WHERE owner_id IS NULL').get().n, 0);

  const backups = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(backups.length, 1, 'a backup is taken before migrating');
  const copy = new DatabaseSync(path.join(dir, 'backups', backups[0]));
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM listings').get().n, 2);
});

test('running migrations again changes nothing', () => {
  const { db, dir } = legacyDatabase();
  migrate(db, { dataDir: dir });
  assert.deepEqual(migrate(db, { dataDir: dir }), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
  assert.equal(db.prepare('SELECT email FROM users').get().email, 'owner@localhost');
});

test('a brand-new database migrates without a backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'realestate-fresh-'));
  const db = new DatabaseSync(path.join(dir, 'realestate.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, { dataDir: dir }).length, 44);
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
});
