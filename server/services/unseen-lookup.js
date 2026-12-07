// Resolve actual movie titles for AMC Screen/Scream Unseen watches by parsing
// r/AMCsAList megathreads. The current sticky megathread lists recent reveals;
// older megathreads cover ranges (1-22, 21-32, ...) and are linked from the body.
//
// Reddit closed itself to logged-out readers: the JSON API, then search feeds
// (Nov 2026), then every feed (Dec 2026: rss.reddit.com answers "Not Found"
// for any subreddit). So posts come from Arctic Shift, a public Reddit
// archive, with nothing to set up. It saves a post when it is made and not
// after, which suits the megathread: a new one goes up each week carrying
// every reveal so far and AMC's clues for the next screenings. A reveal shows
// up with the next week's thread rather than the night of the screening.
//
// An instance with its own Reddit app (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET)
// reads Reddit's API instead and sees edits as they happen. Either way a post
// arrives as rendered body HTML, so the parsing below does not care which
// route it came by.
//
// The megathread is found by the newest one posted, then the last id that
// worked, kept in app_state.

const cheerio = require('cheerio');
const { pool } = require('../db');
const logger = require('../logger');
const tmdb = require('./tmdb');
const trakt = require('./trakt');
const jobStatus = require('./job-status');

const USER_AGENT = 'marquee/1.0 (self-hosted AMC tracker; +https://github.com/ijoshi129/marquee)';
const SUBREDDIT = 'AMCsAList';
const ARCHIVE = 'https://arctic-shift.photon-reddit.com/api';
const ARCHIVE_SEARCH_DAYS = 60;
const API = 'https://oauth.reddit.com';
const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
// Reddit asks API clients to name themselves as platform:app:version.
const API_UA = 'server:marquee:1.0 (self-hosted AMC tracker; +https://github.com/ijoshi129/marquee)';
const API_GAP_MS = 700;
const apiPaths = {
  listing: `/r/${SUBREDDIT}/hot?limit=25&raw_json=1`,
  search: `/r/${SUBREDDIT}/search?q=screen+unseen+megathread&restrict_sr=1&sort=new&t=year&limit=25&raw_json=1`,
  post: (postId) => `/comments/${postId}?limit=1&depth=1&raw_json=1`,
};

const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
// A remembered megathread stops gaining reveals once its successor is posted,
// so go back to looking for the current one much sooner than a real hit.
const REMEMBERED_TTL_MS = 60 * 60 * 1000;
const MEGATHREAD_STATE_KEY = 'unseen_megathread_id';
let fetchGapMs = 3000;
const THROTTLED_BACKOFF_MS = 20000;
const FETCH_ATTEMPTS = 3;
const LOOKUP_TIME_ZONE = process.env.APP_TIMEZONE || process.env.TZ || 'America/New_York';
// postId → { entries, predecessorUrls, fetchedAt }
const threadCache = new Map();
let currentMegathreadCache = null; // { id, fetchedAt }
let olderThreads = [];
let rememberedId = null;

// Keyed on the first three letters: the megathread mixes full month names with
// abbreviations ("July 27 2026" and "Aug 10 2026" sit in the same list), and
// September shows up as both "Sep" and "Sept".
const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const monthIndex = (name) => MONTHS[String(name).slice(0, 3).toLowerCase()];

// Each entry is an AMC link in the post body. Two formats observed:
//   OLD: "66.Primate -R  - Paramount - January 05 2026"  → title inline
//   NEW: "83.Rated R  - 1h57m - June 1 2026"             → title NOT inline;
//        a "- Revealed As: >!Movie Title!<" bullet follows below.
// The link's href slug carries the screen|scream type and the date.

// "Revealed As: >!Title!<" (spoilers re-inlined from <span class="md-spoiler-text">).
const REVEAL_RE = /Revealed\s+As\s*:\s*>!\s*(.+?)\s*!</i;

// Pull the entry number, optional inline title, rating, optional middle field
// (studio or runtime), and the date off a link's rendered text.
const ENTRY_TEXT_RE =
  /^(\d+)\.(.+?)\s*-\s*([A-Z][a-z]+\s+\d{1,2}(?:\s*&\s*\d{1,2})?\s+\d{4})\s*$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastFetchAt = 0;

function apiCredentials() {
  const id = (process.env.REDDIT_CLIENT_ID || '').trim();
  const secret = (process.env.REDDIT_CLIENT_SECRET || '').trim();
  return id && secret ? { id, secret } : null;
}

let token = null; // { value, expiresAt }
async function apiToken(creds) {
  if (token && token.expiresAt - Date.now() > 60_000) return token.value;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${creds.id}:${creds.secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': API_UA,
    },
    body: 'grant_type=client_credentials',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Reddit refused the app credentials (${res.status}${body.error ? ` ${body.error}` : ''})`);
  }
  token = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return token.value;
}

async function apiGet(path) {
  const creds = apiCredentials();
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    const gap = Math.min(fetchGapMs, API_GAP_MS) - (Date.now() - lastFetchAt);
    if (gap > 0) await sleep(gap);
    lastFetchAt = Date.now();
    const res = await fetch(API + path, {
      headers: { Authorization: `Bearer ${await apiToken(creds)}`, 'User-Agent': API_UA },
    });
    if (res.ok) return res.json();
    if (res.status === 401 && attempt < FETCH_ATTEMPTS - 1) {
      token = null;
      continue;
    }
    if (res.status !== 429 || attempt === FETCH_ATTEMPTS - 1) {
      throw new Error(`Reddit API ${res.status} ${res.statusText} for ${path.split('?')[0]}`);
    }
    await sleep(THROTTLED_BACKOFF_MS * (attempt + 1));
  }
}

// A listing's posts, shaped like feed entries. raw_json=1 keeps selftext_html
// unescaped, so it is the same body HTML a feed entry carried.
function apiEntries(listing) {
  const children = (listing && listing.data && listing.data.children) || [];
  return children
    .filter((c) => c && c.kind === 't3' && c.data && c.data.id)
    .map((c) => ({
      postId: c.data.id,
      isPost: true,
      title: String(c.data.title || '').trim(),
      bodyHtml: c.data.selftext_html || '',
    }));
}

// Reddit markdown as the HTML Reddit would render, as far as the parser needs:
// links kept as links, emphasis and backslash escapes dropped, spoilers left
// as >!…!< text, which is what REVEAL_RE reads.
function markdownToHtml(md) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const plain = (t) => t.replace(/\\([\\`*_{}[\]()#+\-.!>~^|])/g, '$1').replace(/\*+/g, '');
  const source = String(md || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const link = /\[((?:\\.|[^\]\\])*)\]\((https?:\/\/[^)\s]+)\)/g;
  const lines = source.split('\n').map((line) => {
    let out = '';
    let at = 0;
    for (const m of line.matchAll(link)) {
      out += esc(plain(line.slice(at, m.index))) + `<a href="${esc(m[2])}">${esc(plain(m[1]))}</a>`;
      at = m.index + m[0].length;
    }
    return `<p>${out}${esc(plain(line.slice(at)))}</p>`;
  });
  return `<div class="md">${lines.join('\n')}</div>`;
}

async function archiveGet(path) {
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    const res = await fetch(ARCHIVE + path, { headers: { 'User-Agent': USER_AGENT } });
    const body = await res.json().catch(() => null);
    if (res.ok && body && Array.isArray(body.data)) return body.data;
    // A busy archive answers "Timeout. Maybe slow down a bit".
    if (attempt === FETCH_ATTEMPTS - 1) {
      throw new Error(`Reddit archive ${res.status}${body && body.error ? `: ${body.error}` : ''}`);
    }
    await sleep(Math.max(fetchGapMs, 1) * (attempt + 1));
  }
}

const archiveEntries = (posts) =>
  posts
    .filter((p) => p && p.id)
    .map((p) => ({
      postId: p.id,
      isPost: true,
      title: String(p.title || '').trim(),
      bodyHtml: p.selftext ? markdownToHtml(p.selftext) : '',
    }));

// The newest megathreads, newest first, bodies and all. The archive refuses
// title searches when busy, so recent posts are listed by date (titles only),
// the megathreads picked out here, then fetched by id.
const ARCHIVE_PAGES = 4;
const ARCHIVE_THREADS = 6;
async function archiveMegathreads() {
  const ids = [];
  let before = '';
  const after = Math.floor((Date.now() - ARCHIVE_SEARCH_DAYS * 24 * 60 * 60 * 1000) / 1000);
  for (let page = 0; page < ARCHIVE_PAGES && ids.length < ARCHIVE_THREADS; page++) {
    const posts = await archiveGet(
      `/posts/search?subreddit=${SUBREDDIT}&after=${after}${before}&sort=desc&limit=100&fields=id,title,created_utc`
    );
    for (const p of posts) {
      if (isMegathread({ isPost: true, title: String(p.title || '') }) && ids.length < ARCHIVE_THREADS) ids.push(p.id);
    }
    if (posts.length < 100) break;
    before = `&before=${posts[posts.length - 1].created_utc}`;
  }
  if (!ids.length) return [];
  const bodies = archiveEntries(await archiveGet(`/posts/ids?ids=${ids.join(',')}`));
  return ids.map((id) => bodies.find((e) => e.postId === id)).filter(Boolean);
}

// The posts behind one read: Reddit's API with an app's credentials, else the
// archive. 'listing' is the newest megathreads.
async function readReddit(what, postId) {
  if (apiCredentials()) {
    const json = await apiGet(what === 'post' ? apiPaths.post(postId) : apiPaths[what]);
    return apiEntries(Array.isArray(json) ? json[0] : json);
  }
  if (what === 'post') return archiveEntries(await archiveGet(`/posts/ids?ids=${postId}`));
  return archiveMegathreads();
}

function parseDateString(s) {
  // "January 05 2026", "Aug 10 2026", or "May 3 & 4 2026"
  const m = /^([A-Z][a-z]+)\s+(\d{1,2})(?:\s*&\s*(\d{1,2}))?\s+(\d{4})$/i.exec(s.trim());
  if (!m) return [];
  const month = monthIndex(m[1]);
  if (month === undefined) return [];
  const year = parseInt(m[4], 10);
  const d1 = parseInt(m[2], 10);
  const fmt = (d) =>
    `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dates = [fmt(d1)];
  if (m[3]) dates.push(fmt(parseInt(m[3], 10)));
  return dates;
}

function formatDateInTimeZone(value, timeZone = LOOKUP_TIME_ZONE) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const year = get('year');
    const month = get('month');
    const day = get('day');
    return year && month && day ? `${year}-${month}-${day}` : null;
  } catch (err) {
    logger.error({ err }, `unseen-lookup: invalid timezone ${timeZone}`);
    return date.toISOString().slice(0, 10);
  }
}

function addDaysToIsoDate(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function lookupDatesForWatch(w) {
  const dates = [];
  const push = (date) => {
    if (date && !dates.includes(date)) dates.push(date);
  };

  if (w.showtime) {
    push(formatDateInTimeZone(w.showtime));
    push(new Date(w.showtime).toISOString().slice(0, 10));
  } else if (w.watched_at) {
    const localDate = formatDateInTimeZone(w.watched_at);
    push(localDate);
    push(addDaysToIsoDate(localDate, -1));
    push(new Date(w.watched_at).toISOString().slice(0, 10));
  }

  return dates;
}

// Parse the megathread body (a cheerio-wrapped `.md` element). Each Screen/
// Scream Unseen is an <a> to amctheatres.com; the reveal for new-format entries
// is a "Revealed As: >!Title!<" bullet between this link and the next.
// "1h54m" or "2h" in minutes, else null.
function runtimeMinutes(text) {
  const m = /\b(\d+)\s*h(?:\s*(\d+)\s*m)?/i.exec(text || '');
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : null;
}

// Every numbered entry in a megathread. A revealed one carries its title; one
// still to come carries only what AMC has published, its rating and runtime.
function readEntries($, md) {
  const entries = [];
  if (!md || !md.length) return entries;

  // Re-inline spoiler spans as >!…!< so REVEAL_RE works on the flat text.
  md.find('span.md-spoiler-text').each((i, el) => {
    $(el).replaceWith(`>!${$(el).text()}!<`);
  });
  // Collapse whitespace so the normalized link text below locates cleanly.
  const fullText = md.text().replace(/\s+/g, ' ');

  const anchors = md.find('a[href*="amctheatres.com/movies/amc-"]').toArray();
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const linkText = $(a).text().trim().replace(/\s+/g, ' ');
    const href = $(a).attr('href') || '';
    const slug = /amc-(screen|scream)-unseen-[^/?#]+/i.exec(href);
    const type = slug ? slug[1].toLowerCase() : 'screen';

    const em = ENTRY_TEXT_RE.exec(linkText);
    if (!em) continue;
    const number = parseInt(em[1], 10);
    const dateStr = em[3];
    let body = em[2].trim(); // "Primate -R - Paramount" | "Rated R - 1h57m"

    let title = null;
    let rating = null;
    let studio = null;
    const inline = /^(.+?)\s*-\s*(R|PG-13|PG|G|NC-17|NR|Unrated)\b\s*(?:-\s*(.+))?$/i.exec(body);
    if (inline) {
      title = inline[1].trim();
      rating = inline[2];
      const middle = (inline[3] || '').trim();
      studio = middle && !/^\d+\s*h(?:\s*\d+\s*m)?$/i.test(middle) ? middle : null;
    } else {
      const rated = /^Rated\s+(R|PG-13|PG|G|NC-17|NR|Unrated)\b/i.exec(body);
      if (rated) rating = rated[1];
    }

    // New-format: title comes from a "Revealed As: >!…!<" bullet below, up to
    // the next entry link (or +500 chars).
    if (!title) {
      const start = fullText.indexOf(linkText);
      const from = start >= 0 ? start + linkText.length : 0;
      const nextText = i + 1 < anchors.length ? $(anchors[i + 1]).text().trim().replace(/\s+/g, ' ') : null;
      const nextIdx = nextText ? fullText.indexOf(nextText, from) : -1;
      const end = nextIdx >= 0 ? nextIdx : Math.min(fullText.length, from + 500);
      const reveal = REVEAL_RE.exec(fullText.slice(from, end));
      if (reveal && !/^TBD$/i.test(reveal[1])) title = reveal[1].trim();
    }

    const runtime = title ? null : runtimeMinutes(body);
    for (const date of parseDateString(dateStr)) {
      entries.push({ number, title, rating, studio, date, url: href, type, runtime });
    }
  }
  return entries;
}

// The revealed screenings: what the diary needs to name a film it has seen.
function parseMegathread($, md) {
  return readEntries($, md)
    .filter((e) => e.title)
    .map(({ runtime, ...e }) => e);
}

// The screenings still to come, with the rating and runtime AMC has published.
function parseUnrevealed($, md) {
  return readEntries($, md)
    .filter((e) => !e.title && e.rating)
    .map((e) => ({ number: e.number, date: e.date, type: e.type, rating: e.rating.toUpperCase(), runtime: e.runtime }));
}

// Predecessor megathreads are "ASU's N-M" links to reddit (cover earlier ranges).
function extractPredecessorUrls($, md) {
  if (!md || !md.length) return [];
  const out = [];
  md.find('a').each((i, el) => {
    const t = $(el).text().trim();
    const h = $(el).attr('href') || '';
    if (/^ASU's\s+\d+\s*-\s*\d+/i.test(t) && /reddit\.com/.test(h)) out.push(h);
  });
  return out;
}

// Resolve a Reddit link to a post ID. Predecessor megathreads are linked as
// share URLs (/s/<token>) that carry no id, so those need the redirect chased.
async function resolveToPostId(url) {
  let m = /\/comments\/([a-z0-9]+)/i.exec(url);
  if (m) return m[1];
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow' });
    m = /\/comments\/([a-z0-9]+)/i.exec(res.url);
    return m ? m[1] : null;
  } catch (err) {
    logger.error(`unseen-lookup: could not resolve ${url}: ${err.message}`);
    return null;
  }
}

function cacheThread(postId, title, bodyHtml) {
  const $ = cheerio.load(bodyHtml);
  const md = $('.md').first();
  if (!md.length) throw new Error(`no post body for ${postId}`);
  const result = {
    entries: parseMegathread($, md),
    upcoming: parseUnrevealed($, md),
    predecessorUrls: extractPredecessorUrls($, md),
    fetchedAt: Date.now(),
    title,
  };
  threadCache.set(postId, result);
  logger.info(
    `unseen-lookup: cached megathread ${postId} ("${title}") — ${result.entries.length} entries, ${result.predecessorUrls.length} predecessor links`
  );
  return result;
}

async function loadThread(postId) {
  const cached = threadCache.get(postId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;

  // limit=1 because only the post body matters — the comment tree is dead weight.
  const entries = await readReddit('post', postId);
  const post = entries.find((e) => e.isPost && e.bodyHtml);
  if (!post) throw new Error(`no post body for ${postId}`);
  return cacheThread(postId, post.title, post.bodyHtml);
}

const isMegathread = (e) =>
  e.isPost && /megathread/i.test(e.title) && /(screen|scream)\s*unseen/i.test(e.title);

// The megathread is pinned, so it leads the subreddit listing; search covers a
// week where it isn't. Screen and Scream megathreads carry the same shared
// history list, so the first of either is the freshest source.
async function discoverMegathread() {
  const sources = apiCredentials() ? ['listing', 'search'] : ['archive'];
  for (const name of sources) {
    try {
      const found = (await readReddit(name)).filter(isMegathread);
      const hit = found[0];
      if (hit) {
        // Older threads stand in for the share links a body uses for its
        // predecessors, which only Reddit itself can resolve.
        olderThreads = found.slice(1).map((e) => e.postId);
        for (const e of found.slice(1)) {
          if (e.bodyHtml && !threadCache.has(e.postId)) {
            try {
              cacheThread(e.postId, e.title, e.bodyHtml);
            } catch {}
          }
        }
        return { ...hit, source: name };
      }
    } catch (err) {
      logger.error(`unseen-lookup: megathread ${name} failed: ${err.message}`);
    }
  }
  return null;
}

async function rememberMegathread(id) {
  if (id === rememberedId) return;
  try {
    await pool.query(
      `INSERT INTO app_state (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [MEGATHREAD_STATE_KEY, id]
    );
    rememberedId = id;
  } catch (err) {
    logger.error(`unseen-lookup: could not remember megathread ${id}: ${err.message}`);
  }
}

async function recallMegathread() {
  try {
    const { rows } = await pool.query('SELECT value FROM app_state WHERE key = $1', [
      MEGATHREAD_STATE_KEY,
    ]);
    return rows[0] ? rows[0].value : null;
  } catch (err) {
    logger.error(`unseen-lookup: could not recall megathread: ${err.message}`);
    return null;
  }
}

async function findCurrentMegathreadId({ fresh = false } = {}) {
  if (
    !fresh &&
    currentMegathreadCache &&
    Date.now() - currentMegathreadCache.fetchedAt < CACHE_TTL_MS
  ) {
    return currentMegathreadCache.id;
  }

  const hit = await discoverMegathread();
  if (!hit) {
    const remembered = await recallMegathread();
    const why = apiCredentials() ? 'Reddit did not answer' : 'The Reddit archive did not answer';
    await jobStatus.failed('unseen', remembered ? `${why}. An older megathread is being used` : why);
    if (!remembered) return null;
    logger.warn(`unseen-lookup: megathread not found, reusing last known ${remembered}`);
    currentMegathreadCache = {
      id: remembered,
      fetchedAt: Date.now() - CACHE_TTL_MS + REMEMBERED_TTL_MS,
    };
    return remembered;
  }

  // The listing carries the post body, so cache it here rather than spend a
  // second request on the thread.
  if (hit.bodyHtml) {
    try {
      cacheThread(hit.postId, hit.title, hit.bodyHtml);
    } catch (err) {
      logger.error(`unseen-lookup: feed body unusable: ${err.message}`);
    }
  }

  currentMegathreadCache = { id: hit.postId, fetchedAt: Date.now() };
  await rememberMegathread(hit.postId);
  await jobStatus.succeeded('unseen', { source: hit.source, thread: hit.title });
  return hit.postId;
}

// Walk current megathread, then its predecessors, until we find an entry matching date+type
// (or run out of threads).
async function lookupByDate(date, type) {
  const targetType = (type || '').toLowerCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;

  const startId = await findCurrentMegathreadId();
  if (!startId) {
    logger.error('unseen-lookup: could not find current megathread');
    return null;
  }

  const visited = new Set();
  const queue = [startId];
  while (queue.length) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);

    let thread;
    try {
      thread = await loadThread(id);
    } catch (err) {
      logger.error(`unseen-lookup: load ${id} failed: ${err.message}`);
      continue;
    }

    const hit = thread.entries.find(
      (e) => e.date === date && (!targetType || e.type === targetType)
    );
    if (hit) return hit;

    // Predecessors only cover earlier ranges, so a date at or after this
    // thread's oldest entry is already inside the range we just searched —
    // it simply hasn't been revealed yet. Walking back would be five more
    // requests for a guaranteed miss, every retry, for every fresh Unseen.
    const oldest = thread.entries.reduce(
      (min, e) => (min === null || e.date < min ? e.date : min),
      null
    );
    if (oldest && date >= oldest) continue;

    // Queue predecessors for backwards walk.
    for (const pid of olderThreads) {
      if (!visited.has(pid)) queue.push(pid);
    }
    for (const url of thread.predecessorUrls) {
      const pid = await resolveToPostId(url);
      if (pid && !visited.has(pid)) queue.push(pid);
    }
  }
  return null;
}

// What is publicly known about one Unseen before it happens: AMC's rating and
// stated runtime, the reveal if Reddit already has it, and how often each
// studio has supplied a past Unseen. Reads only the current megathread, which
// is normally already cached, so this adds no request of its own.
async function cluesFor(date, type) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const id = await findCurrentMegathreadId();
  if (!id) return null;
  const thread = await loadThread(id);
  const same = (e) => e.date === date && e.type === type;
  const revealed = thread.entries.find(same) || null;
  const pending = (thread.upcoming || []).find(same) || null;
  const studios = {};
  for (const e of thread.entries) {
    if (e.studio) studios[e.studio] = (studios[e.studio] || 0) + 1;
  }
  return {
    revealed: revealed ? { title: revealed.title, rating: revealed.rating || null, studio: revealed.studio || null } : null,
    rating: pending ? pending.rating : revealed && revealed.rating ? revealed.rating.toUpperCase() : null,
    runtime: pending ? pending.runtime : null,
    studios,
  };
}

// The screenings the megathread lists as still to come. Empty when Reddit
// cannot be read: the caller has nothing to go on then.
async function upcomingUnseens() {
  const id = await findCurrentMegathreadId();
  if (!id) return [];
  const thread = await loadThread(id);
  return thread.upcoming || [];
}

// Resolve a watch's actual movie via Reddit + TMDB, update DB. Returns:
//   { resolved: true, tmdbId, title }   on success
//   { resolved: false, reason: '...' }  otherwise (idempotent — does not touch DB)
async function resolveAndAssign(watchId, opts = {}) {
  const { force = false } = opts;
  const r = await pool.query(
    `SELECT id, title, showtime, watched_at, tmdb_id, trakt_sync_requested_at
     FROM watches
     WHERE id = $1`,
    [watchId]
  );
  if (!r.rows.length) return { resolved: false, reason: 'watch not found' };
  const w = r.rows[0];

  if (!force && w.tmdb_id) return { resolved: false, reason: 'already enriched' };

  const m = /AMC\s+(Screen|Scream)\s+Unseen/i.exec(w.title || '');
  if (!m) return { resolved: false, reason: 'not an AMC Screen/Scream Unseen' };
  const type = m[1].toLowerCase();

  const lookupDates = lookupDatesForWatch(w);
  if (!lookupDates.length) return { resolved: false, reason: 'no date' };

  let entry = null;
  let isoDate = null;
  for (const date of lookupDates) {
    entry = await lookupByDate(date, type);
    if (entry) {
      isoDate = date;
      break;
    }
  }
  if (!entry) {
    logger.info(
      `unseen-lookup: no megathread entry for ${lookupDates.join(', ')} (${type}) — watch ${watchId}`
    );
    return { resolved: false, reason: 'no megathread entry' };
  }

  logger.info(
    `unseen-lookup: ${isoDate} (${type}) → "${entry.title}" (#${entry.number}, ${entry.studio})`
  );

  let tmdbId = null;
  let needsReview = true;
  try {
    const match = await tmdb.autoMatch(entry.title, {
      year: tmdb.yearOf(w.showtime || w.watched_at),
    });
    if (match) {
      tmdbId = match.tmdb_id;
      needsReview = !!match.needs_review;
    }
  } catch (err) {
    logger.error({ err: err }, 'unseen-lookup TMDB enrichment failed');
  }

  // We found the megathread entry but couldn't pin it to a TMDB id (no match or
  // a transient TMDB error). Report not-resolved so the rechecker burns a normal
  // retry and eventually abandons, and never write a NULL over an existing id.
  if (!tmdbId) {
    return { resolved: false, reason: 'no TMDB match for revealed title' };
  }

  await pool.query(
    `UPDATE watches
     SET tmdb_id = $1,
         tmdb_needs_review = $2,
         updated_at = NOW()
     WHERE id = $3`,
    [tmdbId, needsReview, watchId]
  );

  if (tmdbId && w.trakt_sync_requested_at) {
    trakt.queueWatch(watchId).catch((err) => {
      logger.error({ err, watch_id: watchId }, 'trakt queue failed (non-fatal)');
    });
  }

  return { resolved: true, tmdbId, title: entry.title, entryNumber: entry.number };
}

// Clear in-memory caches. Called from the manual "Re-check Reddit" path so a
// click immediately re-fetches the megathread instead of serving 12h-stale data.
// The archive's search can take 15 seconds, longer than a tap on the
// candidates waits, so the megathread is fetched at start and kept fresh here.
const WARM_EVERY_MS = 6 * 60 * 60 * 1000;
let warmTimer = null;
function keepWarm() {
  const warm = () =>
    findCurrentMegathreadId({ fresh: true }).catch((err) =>
      logger.error(`unseen-lookup: could not refresh the megathread: ${err.message}`)
    );
  setTimeout(warm, 20_000).unref();
  warmTimer = setInterval(warm, WARM_EVERY_MS);
  warmTimer.unref();
}

function clearCaches() {
  token = null;
  olderThreads = [];
  threadCache.clear();
  currentMegathreadCache = null;
  rememberedId = null;
}

module.exports = {
  resolveAndAssign,
  lookupByDate,
  cluesFor,
  upcomingUnseens,
  parseMegathread,
  parseUnrevealed,
  parseDateString,
  clearCaches,
  keepWarm,
  // exported for tests/scripts
  _internal: {
    loadThread,
    findCurrentMegathreadId,
    setFetchGapMs: (ms) => {
      fetchGapMs = ms;
    },
    apiEntries,
    markdownToHtml,
    threadCache,
    formatDateInTimeZone,
    lookupDatesForWatch,
  },
};
