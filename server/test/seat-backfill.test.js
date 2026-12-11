const assert = require('node:assert/strict');
const { test, afterEach } = require('./harness');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
const { pool } = require('../db');
const { backfillSeatsOnce, DONE_KEY } = require('../services/seat-backfill');

const realQuery = pool.query;
afterEach(() => {
  pool.query = realQuery;
});

// A reservation email as it sits in email_log: the raw message.
const raw = [
  'Subject: Your AMC Order Number 987654321',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<html><body>' +
    [
      'Order Number: 987654321',
      'Your Ticket Reservation Details',
      'Ticket Confirmation#: 123456789',
      'Avengers: Doomsday',
      '6:15 PM 12/20/2026',
      'AMC Monmouth Mall 15',
      'The listed showtime is when trailers and additional content begin.',
      'Auditorium: 18',
      'Reserved Seats: H7',
      'Ticket: 1 Adult; $7.25',
      'Ticket Total: $7.25',
    ]
      .map((l) => `<p>${l}</p> `)
      .join('') +
    '</body></html>',
].join('\r\n');

function fakeDb({ done = false } = {}) {
  const calls = [];
  pool.query = async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM app_state/.test(sql)) return { rows: done ? [{ '?column?': 1 }] : [] };
    if (/FROM watches w/.test(sql)) return { rows: [{ id: 'w1', title: 'Avengers: Doomsday', raw_html: raw }] };
    return { rows: [] };
  };
  return calls;
}

test('seat backfill: a booking from before migration 018 gets its seat, and the run is remembered', async () => {
  const calls = fakeDb();
  const result = await backfillSeatsOnce();
  assert.deepEqual(result, { checked: 1, filled: 1, nothing: 0 });
  const update = calls.find((c) => /UPDATE watches/.test(c.sql));
  assert.deepEqual(update.params, ['w1', '18', ['H7'], 1]);
  const mark = calls.find((c) => /INSERT INTO app_state/.test(c.sql));
  assert.equal(mark.params[0], DONE_KEY);
});

test('seat backfill: once it has run, a later boot leaves the bookings alone', async () => {
  const calls = fakeDb({ done: true });
  assert.equal(await backfillSeatsOnce(), null);
  assert.equal(calls.length, 1);
});
