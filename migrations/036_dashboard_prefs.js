'use strict';
// Each person's dashboard choices (lib/dashboard-prefs): box order and hidden boxes.
module.exports = function up(db) {
  db.exec("ALTER TABLE user_prefs ADD COLUMN dashboard_json TEXT CHECK (dashboard_json IS NULL OR json_valid(dashboard_json))");
};
