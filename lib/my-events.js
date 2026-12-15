'use strict';
// Reminders for personal calendar events (resource my_events). The daily job
// runs once per UTC day, so "on the day" arrives that day or the evening
// before in the Americas; the message names the date rather than saying
// "today" or "tomorrow" (the server's clock is not the person's).

const { db } = require('../db');
const notify = require('./notify');

const DAYS = { on_the_day: 0, '1_day_before': 1, '2_days_before': 2, '1_week_before': 7 };
const fmt = (d) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));

/** Sends due reminders; returns how many were sent. */
function remind(now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const rows = db.prepare(`SELECT e.*, p.name AS property_name FROM my_events e LEFT JOIN properties p ON p.id = e.property_id
    WHERE e.remind != 'none' AND e.reminded_at IS NULL AND e.starts_on >= ?`).all(today);
  let sent = 0;
  for (const r of rows) {
    const due = new Date(`${r.starts_on}T00:00:00Z`); due.setUTCDate(due.getUTCDate() - DAYS[r.remind]);
    if (due.toISOString().slice(0, 10) > today) continue;
    notify.notify(r.created_by, {
      kind: 'my_event', title: `Reminder: ${r.title}`,
      body: [`${fmt(r.starts_on)}${r.start_time ? ` at ${r.start_time}` : ''}${r.ends_on && r.ends_on > r.starts_on ? ` to ${fmt(r.ends_on)}` : ''}`, r.property_name, r.notes].filter(Boolean).join('\n'),
      link: `/app/my_events/${r.id}`, dedupeKey: `my_event:${r.id}:${r.starts_on}:${r.remind}`, email: true,
    });
    db.prepare("UPDATE my_events SET reminded_at = datetime('now') WHERE id = ?").run(r.id);
    sent += 1;
  }
  return sent;
}

module.exports = { remind, DAYS };
