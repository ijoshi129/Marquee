#!/usr/bin/env node
// Read the auditorium, seats and ticket count out of the reservation email
// behind every watch that is missing them. Only fills blanks, so it is safe to
// run again. The server also does this once on its own at boot (see
// services/seat-backfill.js); this is for running it by hand.
//
//   docker exec marquee node scripts/backfill-seats.js
//   docker exec marquee node scripts/backfill-seats.js --dry-run

require('dotenv').config({ quiet: true, path: require('path').join(__dirname, '..', '..', '.env') });

const { pool } = require('../db');
const { backfillSeats } = require('../services/seat-backfill');

const dryRun = process.argv.includes('--dry-run');

(async () => {
  const result = await backfillSeats({
    dryRun,
    onRow: (r) => {
      if (r.error) return console.log(`  could not read the email for "${r.title}": ${r.error}`);
      const seats = r.seats ? `seat${r.seats.length > 1 ? 's' : ''} ${r.seats.join(', ')}` : 'no seats listed';
      console.log(`  ${r.title}: auditorium ${r.auditorium || '?'}, ${seats}`);
    },
  });
  console.log(`${result.checked} watch row(s) with a reservation email and something missing${dryRun ? ' (dry run)' : ''}`);
  console.log(`${dryRun ? 'Would fill' : 'Filled'} ${result.filled}, nothing to read in ${result.nothing}`);
  await pool.end();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
