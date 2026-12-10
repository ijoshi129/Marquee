// Fill in the auditorium, seats and ticket count on bookings that came in
// before migration 018 added them, by reading them out of the reservation
// email each booking was made from. Without them a booking has no seat map.
//
// Runs once on its own at boot, so an instance that upgrades past 018 does not
// depend on someone remembering to run scripts/backfill-seats.js. Only fills
// blanks, so running it again (by hand, or on a later boot) changes nothing.

const { simpleParser } = require('mailparser');
const { pool } = require('../db');
const logger = require('../logger');
const reservationParser = require('../parsers/amc-reservation');

const DONE_KEY = 'seat_backfill_done';

async function backfillSeats({ dryRun = false, onRow = () => {} } = {}) {
  const { rows } = await pool.query(
    `SELECT w.id, w.title, el.raw_html
       FROM watches w
       JOIN email_log el ON el.gmail_message_id = w.reservation_email_id
      WHERE w.auditorium IS NULL OR w.seats IS NULL OR w.ticket_count IS NULL
      ORDER BY w.created_at`
  );

  let filled = 0;
  let nothing = 0;
  for (const r of rows) {
    let fields = null;
    try {
      const mail = await simpleParser(r.raw_html || '');
      fields = reservationParser.parse({
        subject: mail.subject || '',
        html: mail.html || mail.textAsHtml || '',
        text: mail.text || '',
      }).fields;
    } catch (err) {
      onRow({ title: r.title, error: err.message });
    }
    const seats = fields && fields.seats && fields.seats.length ? fields.seats : null;
    if (!fields || (!fields.auditorium && !seats && !fields.ticket_count)) {
      nothing += 1;
      continue;
    }
    if (!dryRun) {
      await pool.query(
        `UPDATE watches SET auditorium = COALESCE(auditorium, $2), seats = COALESCE(seats, $3),
                ticket_count = COALESCE(ticket_count, $4)
          WHERE id = $1`,
        [r.id, fields.auditorium || null, seats, fields.ticket_count || null]
      );
    }
    filled += 1;
    onRow({ title: r.title, auditorium: fields.auditorium || null, seats });
  }
  return { checked: rows.length, filled, nothing };
}

// The boot-time run: once per instance, remembered in app_state. A failure is
// logged and left unmarked, so the next boot tries again.
async function backfillSeatsOnce() {
  const { rows } = await pool.query('SELECT 1 FROM app_state WHERE key = $1', [DONE_KEY]);
  if (rows.length) return null;
  const result = await backfillSeats();
  await pool.query(
    `INSERT INTO app_state (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [DONE_KEY, JSON.stringify({ ...result, at: new Date().toISOString() })]
  );
  if (result.filled) logger.info(result, 'seat backfill: filled bookings from their reservation emails');
  return result;
}

module.exports = { backfillSeats, backfillSeatsOnce, DONE_KEY };
