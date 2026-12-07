const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { test } = require('./harness');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
const {
  parseMegathread,
  parseDateString,
  _internal: { markdownToHtml },
} = require('../services/unseen-lookup');

// Shaped like a post's `selftext_html` from the Reddit API — the same rendered
// markup old.reddit.com used to serve, which is why the parser survived the
// move off scraping.
const MEGATHREAD_HTML = `<div class="md"><ul>
<li><p><a href="https://www.amctheatres.com/movies/amc-screen-unseen-january-05-2026-79999">66.Primate -R  - Paramount - January 05 2026</a></p></li>
<li><p><a href="https://www.amctheatres.com/movies/amc-screen-unseen-june-01-2026-80112">83.Rated R  - 1h57m - June 1 2026</a></p>
<ul><li>Revealed As: <span class="md-spoiler-text">The Long Walk</span></li></ul></li>
<li><p><a href="https://www.amctheatres.com/movies/amc-scream-unseen-october-13-2026-80999">12.Rated R - 1h40m - October 13 2026</a></p>
<ul><li>Revealed As: <span class="md-spoiler-text">TBD</span></li></ul></li>
</ul></div>`;

function parse(html) {
  const $ = cheerio.load(html);
  return parseMegathread($, $('.md').first());
}

test('parseMegathread reads inline titles, spoilered reveals, and screen/scream type', () => {
  const entries = parse(MEGATHREAD_HTML);
  // The TBD entry is unrevealed and must not produce a row.
  assert.equal(entries.length, 2);

  assert.deepEqual(
    { title: entries[0].title, date: entries[0].date, type: entries[0].type },
    { title: 'Primate', date: '2026-01-05', type: 'screen' }
  );
  assert.equal(entries[0].studio, 'Paramount');

  assert.deepEqual(
    { title: entries[1].title, date: entries[1].date, type: entries[1].type },
    { title: 'The Long Walk', date: '2026-06-01', type: 'screen' }
  );
  // A runtime in the middle field is not a studio.
  assert.equal(entries[1].studio, null);
});

test('parseMegathread returns nothing for an empty body', () => {
  assert.deepEqual(parse('<div class="md"></div>'), []);
});

// The megathread as the archive holds it: Reddit markdown, copied from the
// Dec 7 2026 thread.
const MEGATHREAD_MD = [
  '\\- [ASU\'s 1-22](https://www.reddit.com/r/AMCsAList/s/1yamP9K6Wh)',
  '[106.***Hershey -PG***  \\- Angel Studios - Nov 16 2026](https://www.amctheatres.com/movies/amc-screen-unseen-november-16-85583)',
  '\\- **ARR**\\-1h54m **AR**\\-1h48m',
  '[107.***Rated R***  \\- 1h58m - Dec 7 2026](https://www.amctheatres.com/movies/amc-screen-unseen-december-7-85700)',
  '\\- **ARR**\\-2h9m **AR**\\-TBD ',
  '\\- Revealed As: >!TBD!<',
  '[83.Rated R  - 1h57m - June 1 2026](https://www.amctheatres.com/movies/amc-screen-unseen-june-01-2026-80112)',
  '\\- Revealed As: >!The Long Walk!<',
  '[12.Rated R - 1h40m - October 13 2026](https://www.amctheatres.com/movies/amc-scream-unseen-october-13-2026-80999)',
  '\\- Revealed As: &gt;!TBD!&lt; &amp; more',
].join('\n');

test('markdownToHtml gives the parser the reveals and the clues', () => {
  const $ = cheerio.load(markdownToHtml(MEGATHREAD_MD));
  const md = $('.md').first();
  assert.deepEqual(
    parseMegathread($, md).map((e) => [e.number, e.title, e.date, e.type, e.studio]),
    [
      [106, 'Hershey', '2026-11-16', 'screen', 'Angel Studios'],
      [83, 'The Long Walk', '2026-06-01', 'screen', null],
    ]
  );
  const $2 = cheerio.load(markdownToHtml(MEGATHREAD_MD));
  const { parseUnrevealed: unrevealed } = require('../services/unseen-lookup');
  assert.deepEqual(unrevealed($2, $2('.md').first()).map((e) => [e.number, e.rating, e.runtime]), [
    [107, 'R', 118],
    [12, 'R', 100],
  ]);
});

test('markdownToHtml escapes what is not a link', () => {
  const html = markdownToHtml('<script>x</script> [a](javascript:alert(1)) [b](https://x.example/"q)');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('href="javascript'));
  assert.ok(html.includes('href="https://x.example/&quot;q"'));
});

test('parseDateString handles single and two-day screenings', () => {
  assert.deepEqual(parseDateString('January 05 2026'), ['2026-01-05']);
  assert.deepEqual(parseDateString('May 3 & 4 2026'), ['2026-05-03', '2026-05-04']);
  assert.deepEqual(parseDateString('not a date'), []);
});

// The megathread mixes both forms in one list — full names through July 2026,
// abbreviations from August on.
test('parseDateString accepts abbreviated month names', () => {
  assert.deepEqual(parseDateString('Aug 10 2026'), ['2026-08-10']);
  assert.deepEqual(parseDateString('Sept 7 2026'), ['2026-09-07']);
  assert.deepEqual(parseDateString('Dec 25 2026'), ['2026-12-25']);
  assert.deepEqual(parseDateString('Foo 10 2026'), []);
});

// Megathread discovery: the archive's newest megathread, else the last one
// that worked.
const { pool } = require('../db');
const unseenLookup = require('../services/unseen-lookup');
const { afterEach } = require('./harness');

const archivePost = (id, title = 'AMC Screen Unseen Megathread - November 9 2026', selftext = MEGATHREAD_MD) => ({
  id,
  title,
  selftext,
});

unseenLookup._internal.setFetchGapMs(0);

const realFetch = global.fetch;
const realQuery = pool.query;
afterEach(() => {
  global.fetch = realFetch;
  pool.query = realQuery;
  unseenLookup.clearCaches();
});

// respond(url) gives a list of posts, an { error } body, or a status number.
function stubArchive(respond) {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    const r = respond(url);
    if (typeof r === 'number') return { ok: false, status: r, json: async () => ({}) };
    if (r && r.error) return { ok: true, status: 200, json: async () => ({ data: null, error: r.error }) };
    return { ok: true, status: 200, json: async () => ({ data: r }) };
  };
  return urls;
}

function stubState(initial) {
  const state = { value: initial, writes: 0 };
  pool.query = async (sql, params) => {
    if (!/app_state/.test(sql)) throw new Error(`unexpected query: ${sql}`);
    // app_state also holds each job's run record; only the megathread id matters here.
    if (params[0] !== 'unseen_megathread_id') return { rows: [] };
    if (/^\s*INSERT/.test(sql)) {
      state.value = params[1];
      state.writes += 1;
      return { rows: [] };
    }
    return { rows: state.value ? [{ value: state.value }] : [] };
  };
  return state;
}

test('megathread discovery takes the newest megathread from the archive, body and all', async () => {
  const urls = stubArchive(() => [archivePost('1y4g3ra', 'AMC Screen Unseen Megathread - Dec 7 2026'), archivePost('1xuj0cm')]);
  const state = stubState(null);

  assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1y4g3ra');
  // Recent posts by date (the archive refuses title searches when busy), then
  // the megathreads' bodies by id.
  assert.equal(urls.length, 2);
  assert.match(urls[0], /arctic-shift\.photon-reddit\.com\/api\/posts\/search\?subreddit=AMCsAList&after=\d+&sort=desc/);
  assert.ok(!/title=/.test(urls[0]));
  assert.match(urls[1], /\/posts\/ids\?ids=1y4g3ra,1xuj0cm$/);
  assert.equal(state.value, '1y4g3ra');
  const hit = await unseenLookup.lookupByDate('2026-06-01', 'screen');
  assert.equal(hit.title, 'The Long Walk');
  assert.equal(urls.length, 2);
  const clues = await unseenLookup.cluesFor('2026-12-07', 'screen');
  assert.deepEqual([clues.rating, clues.runtime, clues.revealed], ['R', 118, null]);
});

test('an older reveal is found in an older megathread without asking Reddit', async () => {
  const urls = stubArchive(() => [
    archivePost('1new', 'AMC Screen Unseen Megathread - Dec 7 2026', '[107.***Rated R***  \\- 1h58m - Dec 7 2026](https://www.amctheatres.com/movies/amc-screen-unseen-december-7-85700)\n[106.***Hershey -PG***  \\- Angel Studios - Nov 16 2026](https://www.amctheatres.com/movies/amc-screen-unseen-november-16-85583)'),
    archivePost('1old'),
  ]);
  stubState(null);
  const hit = await unseenLookup.lookupByDate('2026-06-01', 'screen');
  assert.equal(hit.title, 'The Long Walk');
  assert.ok(urls.every((u) => /arctic-shift/.test(u)));
});

test('only megathreads are fetched in full, and the listing pages back to find them', async () => {
  const chatter = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, title: 'Weekly chat', created_utc: 2000 - i }));
  const urls = stubArchive((url) => {
    if (/\/posts\/ids/.test(url)) return [archivePost('1y4g3ra', 'AMC Screen Unseen Megathread - Dec 7 2026')];
    return /before=1901/.test(url) ? [{ id: '1y4g3ra', title: 'AMC Screen Unseen Megathread - Dec 7 2026', created_utc: 1800 }] : chatter;
  });
  stubState(null);
  assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1y4g3ra');
  assert.equal(urls.length, 3);
  assert.match(urls[2], /ids=1y4g3ra$/);
});

test('a busy archive is asked again before giving up', async () => {
  let n = 0;
  stubArchive(() => (++n === 1 ? { error: 'Timeout. Maybe slow down a bit' } : [archivePost('1y4g3ra')]));
  stubState(null);
  assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1y4g3ra');
  assert.equal(n, 3);
});

test('megathread discovery reuses the last known thread when the archive is down', async () => {
  const urls = stubArchive((url) => (/posts\/ids\?ids=1xold/.test(url) ? [archivePost('1xold')] : 503));
  const state = stubState('1xold');

  assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1xold');
  assert.equal(state.writes, 0);
  const hit = await unseenLookup.lookupByDate('2026-06-01', 'screen');
  assert.equal(hit.title, 'The Long Walk');
  assert.match(urls[urls.length - 1], /posts\/ids\?ids=1xold/);
});

test('megathread discovery reports nothing when the archive is down and no thread is remembered', async () => {
  stubArchive(() => 503);
  stubState(null);
  assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), null);
});

const { parseUnrevealed } = require('../services/unseen-lookup');

// The shape the megathread took on 2026-11-16: past screenings carry their
// title inline, the ones still to come carry AMC's rating and runtime.
const UPCOMING_HTML = `<div class="md"><ul>
<li><p><a href="https://www.amctheatres.com/movies/amc-screen-unseen-november-9-85345">105.Paper Tiger -R - NEON - Nov 9 2026</a></p></li>
<li><p><a href="https://www.amctheatres.com/movies/amc-screen-unseen-november-16-85583">106.Rated PG - 1h54m - Nov 16 2026</a> - ARR-1h54m AR-TBD - Screen Unseen - Revealed As: TBD</p></li>
<li><p><a href="https://www.amctheatres.com/movies/amc-screen-unseen-december-14-85614">107.Rated PG-13 - 2h9m - Dec 14 2026</a> - Revealed As: TBD</p></li>
<li><p><a href="https://www.amctheatres.com/movies/amc-scream-unseen-december-21-85615">108.Rated R - 2h - Dec 21 2026</a> - Revealed As: TBD</p></li>
</ul></div>`;

test('parseUnrevealed reads the rating and runtime of the screenings still to come', () => {
  const $ = cheerio.load(UPCOMING_HTML);
  assert.deepEqual(parseUnrevealed($, $('.md').first()), [
    { number: 106, date: '2026-11-16', type: 'screen', rating: 'PG', runtime: 114 },
    { number: 107, date: '2026-12-14', type: 'screen', rating: 'PG-13', runtime: 129 },
    { number: 108, date: '2026-12-21', type: 'scream', rating: 'R', runtime: 120 },
  ]);
});

test('the revealed and unrevealed readings of one thread do not overlap', () => {
  const $ = cheerio.load(UPCOMING_HTML);
  const md = $('.md').first();
  const revealed = parseMegathread($, md);
  assert.deepEqual(revealed.map((e) => [e.title, e.date, e.studio]), [['Paper Tiger', '2026-11-09', 'NEON']]);
  // The diary's reader keeps its old shape: no runtime field.
  assert.equal('runtime' in revealed[0], false);
  assert.equal(parseUnrevealed($, md).length, 3);
});

function stubRedditApi(respond) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url, auth: (opts.headers || {}).Authorization || '' });
    if (/access_token/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    }
    const r = respond(url);
    return typeof r === 'number'
      ? { ok: false, status: r, statusText: 'Nope', json: async () => ({}) }
      : { ok: true, status: 200, json: async () => r };
  };
  return calls;
}

const apiPost = (id, title = 'AMC Screen Unseen Megathread - November 9 2026') => ({
  kind: 't3',
  data: { id, title, selftext_html: MEGATHREAD_HTML },
});

test('with app credentials the megathread is read through the API, not the archive', async () => {
  process.env.REDDIT_CLIENT_ID = 'cid';
  process.env.REDDIT_CLIENT_SECRET = 'secret';
  try {
    const calls = stubRedditApi((url) =>
      /\/hot\?/.test(url) ? { kind: 'Listing', data: { children: [apiPost('1chat', 'Weekly chat'), apiPost('1xapi')] } } : 404
    );
    const state = stubState(null);

    assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1xapi');
    assert.equal(state.value, '1xapi');
    assert.match(calls[0].url, /api\/v1\/access_token/);
    assert.match(calls[0].auth, /^Basic /);
    assert.match(calls[1].url, /^https:\/\/oauth\.reddit\.com\/r\/AMCsAList\/hot\?/);
    assert.equal(calls[1].auth, 'Bearer tok');
    assert.ok(!calls.some((c) => /arctic-shift/.test(c.url)));

    const hit = await unseenLookup.lookupByDate('2026-06-01', 'screen');
    assert.equal(hit.title, 'The Long Walk');
    assert.equal(calls.length, 2);
  } finally {
    delete process.env.REDDIT_CLIENT_ID;
    delete process.env.REDDIT_CLIENT_SECRET;
  }
});

test('through the API a thread is read from the post listing', async () => {
  process.env.REDDIT_CLIENT_ID = 'cid';
  process.env.REDDIT_CLIENT_SECRET = 'secret';
  try {
    const calls = stubRedditApi((url) =>
      /\/comments\/1xold\?/.test(url) ? [{ kind: 'Listing', data: { children: [apiPost('1xold')] } }, { kind: 'Listing', data: { children: [] } }] : 403
    );
    stubState('1xold');
    const hit = await unseenLookup.lookupByDate('2026-06-01', 'screen');
    assert.equal(hit.title, 'The Long Walk');
    assert.ok(calls.some((c) => /oauth\.reddit\.com\/comments\/1xold\?/.test(c.url)));
  } finally {
    delete process.env.REDDIT_CLIENT_ID;
    delete process.env.REDDIT_CLIENT_SECRET;
  }
});

test('bad app credentials fall back to the remembered thread and say why', async () => {
  process.env.REDDIT_CLIENT_ID = 'cid';
  process.env.REDDIT_CLIENT_SECRET = 'wrong';
  try {
    global.fetch = async (url) =>
      /access_token/.test(url)
        ? { ok: false, status: 401, json: async () => ({ error: 'invalid_grant' }) }
        : { ok: false, status: 403, statusText: 'Forbidden', json: async () => ({}) };
    stubState('1xold');
    assert.equal(await unseenLookup._internal.findCurrentMegathreadId(), '1xold');
  } finally {
    delete process.env.REDDIT_CLIENT_ID;
    delete process.env.REDDIT_CLIENT_SECRET;
  }
});
