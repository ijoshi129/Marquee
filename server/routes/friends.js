// Owner-facing friends API: friend management, sharing settings, and reads
// from the local cache the sync worker populates. These routes are part of the
// owner's own surface (same posture as /api/watches) — the capability-URL
// boundary lives on /api/federation, not here.

const express = require('express');
const logger = require('../logger');
const { pool } = require('../db');
const fed = require('../services/federation');
const { fetchWithTimeout } = require('../services/http');
const federationSync = require('../workers/federation-sync');
const { cleanSeats, cleanAuditorium } = require('../utils/seats');

const router = express.Router();

// Friend ids are UUIDs — reject a malformed :id with 404 before it reaches
// Postgres as an invalid-uuid cast (which would surface as an opaque 500).
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', (req, res, next, id) => {
  if (!UUID_RX.test(id)) return res.status(404).json({ error: 'Not found' });
  next();
});

const NO_URL_ERROR = 'Tailcat is still starting. Try again in a moment.';

// A pasted URL, checked: { url }, or { error } when unusable.
function readFriendUrl(raw) {
  const url = fed.parseFriendUrl(raw);
  if (url) return { url };
  if (/^\s*https?:/i.test(String(raw))) {
    return { error: 'Web links are no longer used. Ask them for their Tailcat link (tailcat://…).' };
  }
  return { error: 'That doesn’t look like a Marquee friend link (tailcat://…)' };
}

// A first Tailcat dial to a friend can take a few seconds; past this the add
// still succeeds and the sync carries on in the background.
const FIRST_SYNC_WAIT_MS = 12_000;
function withinTime(promise, ms) {
  let timer;
  return Promise.race([
    promise.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const FRIEND_COLUMNS = `id, remote_instance_id, display_name, avatar_url,
  friend_url, last_synced_at, last_error, created_at`;

// GET /api/friends — list friends. friend_url is the value the owner pasted,
// safe to show back; our own minted tokens are never returned (hash-only).
router.get('/', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${FRIEND_COLUMNS} FROM friends ORDER BY created_at DESC`
    );
    res.json(rows);
  } catch (err) {
    logger.error({ err }, 'list friends');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/settings — current sharing settings.
router.get('/settings', async (req, res) => {
  try {
    res.json(await fed.getSettings());
  } catch (err) {
    logger.error({ err }, 'get federation settings');
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/friends/settings — update sharing toggles.
const SETTING_FIELDS = ['share_ratings', 'share_activity', 'share_now_playing', 'share_seats', 'share_stats', 'activity_limit'];
router.put('/settings', async (req, res) => {
  try {
    const updates = [];
    const params = [];
    for (const f of SETTING_FIELDS) {
      if (f in req.body) {
        params.push(req.body[f]);
        updates.push(`${f} = $${params.length}`);
      }
    }
    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });
    await pool.query(
      `UPDATE federation_settings SET ${updates.join(', ')}, updated_at = NOW() WHERE id = TRUE`,
      params
    );
    fed.notifyFriends();
    res.json(await fed.getSettings());
  } catch (err) {
    logger.error({ err }, 'update federation settings');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/identity — this instance's own identity, as friends see it.
router.get('/identity', async (req, res) => {
  try {
    res.json(await fed.getIdentity());
  } catch (err) {
    logger.error({ err }, 'get federation identity');
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/friends/identity { display_name } — rename this instance. INSTANCE_NAME
// only seeds the row on a fresh DB, so this is the only way to change it later.
router.put('/identity', async (req, res) => {
  try {
    const name = ((req.body || {}).display_name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'display_name cannot be empty' });
    await pool.query(
      `UPDATE federation_identity SET display_name = $1 WHERE id = TRUE`,
      [name]
    );
    fed.notifyFriends();
    res.json(await fed.getIdentity());
  } catch (err) {
    logger.error({ err }, 'update federation identity');
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/friends { friend_url?, display_name? }: add a friend. Mints our
// link for them (shown once, only its hash is kept). With their link, they are
// asked who they are before answering, so no name has to be typed; without
// one, the row has no name until they paste ours and connect.
router.post('/', async (req, res) => {
  try {
    if (!fed.canMint()) return res.status(503).json({ error: NO_URL_ERROR });
    const name = ((req.body || {}).display_name || '').trim().slice(0, 120) || null;

    let friendUrl = null;
    if ((req.body || {}).friend_url) {
      const checked = readFriendUrl(req.body.friend_url);
      if (checked.error) return res.status(400).json({ error: checked.error });
      friendUrl = checked.url;
    }

    const token = fed.generateSecret();
    const { rows } = await pool.query(
      `INSERT INTO friends (display_name, friend_url, inbound_token_hash)
       VALUES ($1, $2, $3)
       RETURNING ${FRIEND_COLUMNS}`,
      [name, friendUrl, fed.sha256(token)]
    );
    const myUrl = fed.myUrlFor(token);
    let friend = rows[0];
    if (friendUrl) {
      // Hand them our URL over the channel they just gave us, so they don't
      // have to paste ours back: the connection goes two-way from one add.
      fed.sendConnect(friendUrl, myUrl).catch(() => {});
      await withinTime(federationSync.syncFriendById(friend.id), FIRST_SYNC_WAIT_MS);
      const fresh = await pool.query(`SELECT ${FRIEND_COLUMNS} FROM friends WHERE id = $1`, [friend.id]);
      friend = fresh.rows[0] || friend;
    }
    res.status(201).json({
      ...friend,
      connected: Boolean(friend.last_synced_at && !friend.last_error),
      my_url: myUrl,
    });
  } catch (err) {
    logger.error({ err }, 'add friend');
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/friends/:id { display_name?, friend_url? } — fix a name or paste
// (or re-paste, e.g. after they rotated) their URL.
router.patch('/:id', async (req, res) => {
  try {
    const updates = [];
    const params = [];
    const body = req.body || {};
    if ('display_name' in body) {
      const name = (body.display_name || '').trim().slice(0, 120);
      if (!name) return res.status(400).json({ error: 'display_name cannot be empty' });
      params.push(name);
      updates.push(`display_name = $${params.length}`);
    }
    let newFriendUrl = null;
    if ('friend_url' in body) {
      if (body.friend_url) {
        const checked = readFriendUrl(body.friend_url);
        if (checked.error) return res.status(400).json({ error: checked.error });
        newFriendUrl = checked.url;
      }
      params.push(newFriendUrl);
      updates.push(`friend_url = $${params.length}`);
      // A fresh URL invalidates whatever error the old one earned.
      updates.push(`last_error = NULL`);
    }
    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

    // Reciprocate only when we're pasting into an empty slot (establishing a
    // link), not when tracking a friend's rotation — so we don't needlessly
    // cycle our own token on a healthy connection.
    let wasEmpty = false;
    if (newFriendUrl) {
      const cur = await pool.query('SELECT friend_url FROM friends WHERE id = $1', [req.params.id]);
      if (!cur.rows.length) return res.status(404).json({ error: 'Friend not found' });
      wasEmpty = !cur.rows[0].friend_url;
    }

    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE friends SET ${updates.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length} RETURNING ${FRIEND_COLUMNS}`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Friend not found' });
    if (newFriendUrl) {
      federationSync.syncFriendById(rows[0].id).catch(() => {});
      // Hand them a fresh URL for us over the channel they just gave us, so the
      // link goes two-way from a single paste. We only hold the hash of our old
      // token, so minting a new one is the only way to advertise ourselves; the
      // fresh URL reaches them via their inbox and their broken/empty slot fills.
      if (wasEmpty && fed.canMint()) {
        const token = fed.generateSecret();
        await pool.query(
          'UPDATE friends SET inbound_token_hash = $2, updated_at = NOW() WHERE id = $1',
          [rows[0].id, fed.sha256(token)]
        );
        fed.sendConnect(newFriendUrl, fed.myUrlFor(token)).catch(() => {});
      }
    }
    res.json(rows[0]);
  } catch (err) {
    logger.error({ err }, 'update friend');
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/friends/:id/rotate — mint a fresh capability URL for this friend.
// The old URL stops matching immediately; hand them the new one.
router.post('/:id/rotate', async (req, res) => {
  try {
    if (!fed.canMint()) return res.status(503).json({ error: NO_URL_ERROR });
    const token = fed.generateSecret();
    const { rows } = await pool.query(
      `UPDATE friends SET inbound_token_hash = $2, updated_at = NOW()
        WHERE id = $1 RETURNING id`,
      [req.params.id, fed.sha256(token)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Friend not found' });
    res.json({ my_url: fed.myUrlFor(token) });
  } catch (err) {
    logger.error({ err }, 'rotate friend url');
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/friends/sync-now — trigger an immediate sync of all friends.
router.post('/sync-now', async (req, res) => {
  try {
    await federationSync.syncOnce();
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, 'manual sync');
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/friends/:id/sync — sync just this friend now, returning its fresh state.
router.post('/:id/sync', async (req, res) => {
  try {
    await federationSync.syncFriendById(req.params.id);
    const { rows } = await pool.query(
      `SELECT id, display_name, friend_url, last_synced_at, last_error FROM friends WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Friend not found' });
    res.json(rows[0]);
  } catch (err) {
    logger.error({ err }, 'manual friend sync');
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/friends/:id/test-connection — actively probe whether this friend's
// URL is reachable and still accepted. Diagnostic only; no stored state changes.
const TEST_TIMEOUT_MS = 8000;
router.post('/:id/test-connection', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT friend_url FROM friends WHERE id = $1`,
      [req.params.id]
    );
    const f = rows[0];
    if (!f) return res.status(404).json({ error: 'Friend not found' });
    if (!f.friend_url) {
      return res.json({
        ok: false, reachable: false, authorized: false, ms: 0,
        message: 'No URL saved for this friend yet — ask them for theirs and add it.',
      });
    }

    const t0 = Date.now();
    try {
      const resp = await fetchWithTimeout(`${f.friend_url}/feed`, {}, TEST_TIMEOUT_MS);
      const ms = Date.now() - t0;
      if (resp.ok) {
        return res.json({ ok: true, reachable: true, authorized: true, ms });
      }
      if (resp.status === 401 || resp.status === 404) {
        return res.json({
          ok: false, reachable: true, authorized: false, ms,
          message: 'Reached them, but their URL rejected us — they may have rotated or removed it. Ask for a fresh URL.',
        });
      }
      return res.json({
        ok: false, reachable: true, authorized: false, ms,
        message: `Reached them but got HTTP ${resp.status}.`,
      });
    } catch (err) {
      const ms = Date.now() - t0;
      const message =
        err.name === 'AbortError'
          ? "Timed out — their instance isn't reachable from here. Check the URL and the network between you."
          : `Couldn't connect: ${err.message}`;
      return res.json({ ok: false, reachable: false, authorized: false, ms, message });
    }
  } catch (err) {
    logger.error({ err }, 'test connection');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/feed — merged, chronological activity across all friends.
// Watched films are listed per friend. Upcoming reservations that share the same
// film + theatre + showtime (across friends and you) are merged into a single
// "seeing together" card.
router.get('/feed', async (req, res) => {
  try {
    const [watched, profiles, mine, identity, mineWatched] = await Promise.all([
      pool.query(
        `SELECT fw.friend_id, f.display_name AS friend_name, f.remote_instance_id,
                fw.payload, fw.watched_at
           FROM friend_watches fw JOIN friends f ON f.id = fw.friend_id
          ORDER BY fw.watched_at DESC NULLS LAST
          LIMIT 200`
      ),
      pool.query(
        `SELECT fp.friend_id, f.display_name AS friend_name, f.remote_instance_id, fp.now_playing
           FROM friend_profiles fp JOIN friends f ON f.id = fp.friend_id`
      ),
      pool.query(
        `SELECT w.id AS watch_id, w.tmdb_id, w.title, w.showtime, w.auditorium, w.seats, t.name AS theater_name, tc.payload AS tmdb,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', se.author_name, 'by', se.author_instance_id, 'body', se.body, 'at', se.created_at) ORDER BY se.created_at)
                            FROM social_events se WHERE se.watch_id = w.id AND se.kind = 'comment'), '[]'::jsonb) AS comments
           FROM watches w
           LEFT JOIN theaters t ON t.id = w.theater_id
           LEFT JOIN tmdb_cache tc ON tc.tmdb_id = w.tmdb_id
          WHERE w.status = 'pending' AND w.showtime IS NOT NULL`
      ),
      fed.getIdentity(),
      // Your own watched films, folded into the same timeline as friends' — so
      // the feed reads as one chronological "who saw what," and conversations on
      // your films sit inline on the film's own entry.
      pool.query(
        `SELECT w.id AS watch_id, w.tmdb_id, w.title, w.tags, w.watched_at, w.rating,
                w.showtime, t.name AS theater_name, tc.payload AS tmdb,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', se.author_name, 'by', se.author_instance_id, 'body', se.body, 'at', se.created_at) ORDER BY se.created_at)
                            FROM social_events se WHERE se.watch_id = w.id AND se.kind = 'comment'), '[]'::jsonb) AS comments
           FROM watches w
           LEFT JOIN theaters t ON t.id = w.theater_id
           LEFT JOIN tmdb_cache tc ON tc.tmdb_id = w.tmdb_id
          WHERE w.status = 'watched'
          ORDER BY w.watched_at DESC NULLS LAST
          LIMIT 200`
      ),
    ]);
    const myInstanceId = identity?.instance_id || null;
    // Tag each comment as yours or not, so the thread can render it left/right.
    const markMine = (arr) =>
      Array.isArray(arr) ? arr.map(({ by, ...c }) => ({ ...c, mine: by === myInstanceId })) : [];

    // Strict match key: film (tmdb id, else normalized title) + theatre + minute.
    const norm = (s) => (s || '').trim().toLowerCase();
    const filmKey = (p) => (p.tmdb_id ? `t:${p.tmdb_id}` : `n:${norm(p.tmdb?.title || p.title)}`);
    const matchKey = (p) =>
      `${filmKey(p)}|${norm(p.theater_name)}|${new Date(p.showtime).toISOString().slice(0, 16)}`;

    // A film several of you attended is one screening, so it reads as one card.
    // Same key as upcoming, except an Unseen matches on theatre + minute alone:
    // until TMDB resolves it there's no id, and its raw AMC title differs between
    // instances, so the film half of the key is the one part that can't be trusted.
    const UNSEEN_RX = /AMC\s+(?:Screen|Scream)\s+Unseen/i;
    const isUnseen = (p) =>
      (p.tags || []).some((t) => t === 'Screen Unseen' || t === 'Scream Unseen') ||
      UNSEEN_RX.test(p.title || '');
    const seenKey = (p) =>
      isUnseen(p)
        ? `unseen|${norm(p.theater_name)}|${new Date(p.showtime).toISOString().slice(0, 16)}`
        : matchKey(p);

    const seenGroups = new Map();
    let soloSeq = 0;
    const addSeen = (w) => {
      const p = w.p;
      // Without both a theatre and a showtime there's no evidence two people were
      // in the same room, only that they saw the same film — so it stands alone.
      const matchable =
        p.showtime && p.theater_name && !Number.isNaN(Date.parse(p.showtime));
      const k = matchable ? seenKey(p) : `solo:${soloSeq++}`;
      if (!seenGroups.has(k)) seenGroups.set(k, []);
      seenGroups.get(k).push(w);
    };
    for (const r of watched.rows) {
      const p = r.payload || {};
      addSeen({
        you: false,
        friend_id: r.friend_id,
        name: r.friend_name,
        instance_id: r.remote_instance_id,
        remote_id: p.remote_id,
        comments: p.comments,
        rating: p.rating ?? null,
        watched_at: r.watched_at,
        p,
      });
    }
    for (const r of mineWatched.rows) {
      addSeen({
        you: true,
        friend_id: null,
        name: 'You',
        instance_id: myInstanceId,
        watch_id: r.watch_id,
        comments: r.comments,
        rating: r.rating ?? null,
        watched_at: r.watched_at,
        p: r,
      });
    }

    const watchedItems = [];
    for (const [k, entries] of seenGroups) {
      // One entry per person — a duplicate row on either side shouldn't add a name.
      const seen = new Set();
      const people = entries.filter((w) => {
        const id = w.you ? 'you' : w.friend_id;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const together = people.length > 1;
      const friends = people.filter((w) => !w.you);
      const you = people.find((w) => w.you);
      // Prefer a copy TMDB has resolved for the title, poster and credits — one
      // side may have identified an Unseen before the other.
      const lead = people.find((w) => w.p.tmdb) || people[0];
      const p = lead.p;
      const t = p.tmdb || {};
      // Canonical host for the shared thread, same rule as upcoming: lowest
      // instance id, so every participant converges on one conversation.
      const host = together
        ? people.filter((w) => w.instance_id).sort((a, b) => (a.instance_id < b.instance_id ? -1 : 1))[0]
        : people[0];
      const friendHost = host && !host.you ? host : null;
      const youHost = host && host.you ? host : null;
      // Tapping through opens a profile only when there's exactly one friend.
      const profileFriend = friends.length === 1 ? friends[0] : null;

      watchedItems.push({
        id: together ? `tg:${k}` : you ? `me:${you.watch_id}` : `${friends[0].friend_id}:${friends[0].remote_id}`,
        kind: 'watched',
        together,
        you: !!you,
        // Only merged cards carry a cast; a solo card keeps reading off friend_name.
        people: together
          ? people.map((w) => (w.you ? { name: 'You', you: true } : { name: w.name, friend_id: w.friend_id }))
          : null,
        friend_id: profileFriend ? profileFriend.friend_id : null,
        friend_name: you && !together ? 'You' : profileFriend ? profileFriend.name : friends[0]?.name || null,
        host_friend_id: friendHost ? friendHost.friend_id : null,
        host_remote_id: friendHost ? friendHost.remote_id : null,
        host_own_watch_id: youHost ? youHost.watch_id : null,
        // Your copy regardless of who hosts the thread, so a notification about
        // your film still finds its card once the card is a shared one.
        your_watch_id: you ? you.watch_id : null,
        title: t.title || p.title,
        // Both carried so the client can spot an Unseen: the tag if it's there,
        // else the original AMC title, which is all older rows have.
        tags: p.tags || [],
        source_title: p.title,
        poster_url: t.poster_url || null,
        release_year: t.release_year || null,
        director: t.director || null,
        // On a merged card only your own rating is unambiguous — showing one
        // person's stars for a group would misattribute it.
        rating: together ? you?.rating ?? null : people[0].rating,
        comments: markMine(host ? host.comments : []),
        // Earliest logged time, so a group lands on one day however the two
        // instances happened to record it.
        at: people.reduce(
          (acc, w) => (w.watched_at && (!acc || new Date(w.watched_at) < new Date(acc)) ? w.watched_at : acc),
          null
        ),
      });
    }

    // Gather every upcoming reservation (friends' shared + your own) that has a
    // showtime and theatre, so it can participate in a match.
    const groups = new Map();
    const add = (p, who) => {
      if (!p.showtime || !p.theater_name) return;
      // A peer-supplied showtime that's present but unparseable would throw in
      // matchKey (new Date(...).toISOString()) and take down the whole feed.
      if (Number.isNaN(Date.parse(p.showtime))) return;
      const k = matchKey(p);
      if (!groups.has(k)) groups.set(k, { p, people: [] });
      groups.get(k).people.push(who);
    };
    for (const r of profiles.rows) {
      for (const p of Array.isArray(r.now_playing) ? r.now_playing : []) {
        add(p, { friend_id: r.friend_id, name: r.friend_name, instance_id: r.remote_instance_id, p });
      }
    }
    for (const p of mine.rows) {
      add(p, { you: true, instance_id: myInstanceId, watch_id: p.watch_id, comments: p.comments, p });
    }

    const upcomingItems = [];
    for (const [k, g] of groups) {
      // Dedupe people (one entry per friend / you).
      const seen = new Set();
      const people = g.people.filter((w) => {
        const id = w.you ? 'you' : w.friend_id;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const friends = people.filter((w) => !w.you);
      const youIn = people.some((w) => w.you);

      // A solo *your-only* reservation isn't friend activity — skip it.
      if (friends.length === 0) continue;

      const p = g.p;
      // Canonical host for the shared thread: the participant whose instance id
      // sorts first. Everyone in a mutual group computes the same host, so all
      // comments converge on one thread. The host can be a friend or you.
      const host = people
        .filter((w) => w.instance_id)
        .sort((a, b) => (a.instance_id < b.instance_id ? -1 : 1))[0];
      const friendHost = host && !host.you ? host : null;
      const youHost = host && host.you ? host : null;
      const profileFriend = friends.length === 1 ? friends[0] : null;

      upcomingItems.push({
        id: `up:${k}`,
        kind: 'upcoming',
        together: people.length > 1,
        you: youIn,
        // Each person's seat, when they share it: yours from your own booking,
        // a friend's from what their instance sent.
        people: people.map((w) => ({
          ...(w.you ? { name: 'You', you: true } : { name: w.name, friend_id: w.friend_id }),
          seats: cleanSeats(w.p.seats),
          auditorium: cleanAuditorium(w.p.auditorium),
        })),
        // Tapping the card opens a profile only when there's exactly one friend.
        friend_id: profileFriend ? profileFriend.friend_id : null,
        friend_name: profileFriend ? profileFriend.name : null,
        // The comment thread lives on the host's copy of the film.
        host_friend_id: friendHost ? friendHost.friend_id : null,
        host_remote_id: friendHost ? friendHost.p.remote_id : null,
        host_own_watch_id: youHost ? youHost.watch_id : null,
        comments: markMine(friendHost ? friendHost.p.comments : youHost ? youHost.comments : []),
        title: p.tmdb?.title || p.title,
        poster_url: p.tmdb?.poster_url || null,
        release_year: p.tmdb?.release_year || null,
        director: p.tmdb?.director || null,
        runtime_minutes: p.tmdb?.runtime_minutes || null,
        theater_name: p.theater_name || null,
        showtime: p.showtime || null,
        at: p.showtime || null,
      });
    }

    const items = [...watchedItems, ...upcomingItems].sort((a, b) => {
      if (!a.at && !b.at) return 0;
      if (!a.at) return 1;
      if (!b.at) return -1;
      return new Date(b.at) - new Date(a.at);
    });

    res.json(items.slice(0, 200));
  } catch (err) {
    logger.error({ err }, 'friends feed');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/:id/watches — cached friend watches (WatchCard-shaped payloads).
router.get('/:id/watches', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT payload FROM friend_watches WHERE friend_id = $1
         ORDER BY watched_at DESC NULLS LAST`,
      [req.params.id]
    );
    res.json(rows.map((r) => r.payload));
  } catch (err) {
    logger.error({ err }, 'friend watches');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/:id/profile — cached friend profile (stats + upcoming).
router.get('/:id/profile', async (req, res) => {
  try {
    const friendRes = await pool.query(
      `SELECT id, display_name, avatar_url, last_synced_at, last_error
         FROM friends WHERE id = $1`,
      [req.params.id]
    );
    if (!friendRes.rows.length) return res.status(404).json({ error: 'Not found' });
    const [profRes, mineRes, theirsRes] = await Promise.all([
      pool.query(`SELECT stats, now_playing, fetched_at FROM friend_profiles WHERE friend_id = $1`, [req.params.id]),
      pool.query(
        `SELECT tmdb_id, MAX(rating) AS rating FROM watches
          WHERE status = 'watched' AND tmdb_id IS NOT NULL GROUP BY tmdb_id`
      ),
      pool.query(`SELECT payload FROM friend_watches WHERE friend_id = $1`, [req.params.id]),
    ]);

    // Taste match: films in common, and agreement among films you both rated.
    const mine = new Map(mineRes.rows.map((r) => [r.tmdb_id, r.rating]));
    const theirs = new Map();
    for (const row of theirsRes.rows) {
      const p = row.payload || {};
      if (p.tmdb_id) theirs.set(p.tmdb_id, p.rating ?? null);
    }
    let inCommon = 0;
    let bothRated = 0;
    let agree = 0;
    for (const [id, myRating] of mine) {
      if (!theirs.has(id)) continue;
      inCommon++;
      const theirRating = theirs.get(id);
      if (myRating != null && theirRating != null) {
        bothRated++;
        if (Math.abs(myRating - theirRating) <= 1) agree++;
      }
    }
    const taste = {
      in_common: inCommon,
      rated_in_common: bothRated,
      agreement_pct: bothRated >= 3 ? Math.round((agree / bothRated) * 100) : null,
    };

    res.json({ ...friendRes.rows[0], ...(profRes.rows[0] || {}), taste });
  } catch (err) {
    logger.error({ err }, 'friend profile');
    res.status(500).json({ error: 'Server error' });
  }
});

// Push to a friend's inbox. Their capability URL is the whole credential.
async function sendToFriend(friendId, payload) {
  const { rows } = await pool.query(
    `SELECT friend_url FROM friends WHERE id = $1`,
    [friendId]
  );
  if (!rows.length) return { status: 404 };
  if (!rows[0].friend_url) return { status: 409 };
  try {
    const resp = await fetchWithTimeout(`${rows[0].friend_url}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }, 10_000);
    return { status: resp.ok ? 200 : 502 };
  } catch {
    return { status: 502 };
  }
}

// POST /api/friends/:id/comment { remote_watch_id, text } — comment on a friend's film.
router.post('/:id/comment', async (req, res) => {
  try {
    const { remote_watch_id, text } = req.body || {};
    if (!remote_watch_id || !(text || '').trim()) {
      return res.status(400).json({ error: 'remote_watch_id and text required' });
    }
    const r = await sendToFriend(req.params.id, {
      kind: 'comment',
      target_watch_id: remote_watch_id,
      body: text,
    });
    if (r.status === 409) return res.status(409).json({ error: 'Add their URL first' });
    if (r.status !== 200) return res.status(r.status).json({ error: 'Could not reach friend' });
    federationSync.syncFriendById(req.params.id).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, 'comment');
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/friends/:id/common — films you and this friend have both watched,
// with both ratings.
router.get('/:id/common', async (req, res) => {
  try {
    const [mineRes, theirsRes] = await Promise.all([
      pool.query(
        `SELECT DISTINCT ON (w.tmdb_id) w.tmdb_id, w.rating,
                tc.payload->>'title' AS title,
                tc.payload->>'poster_url' AS poster_url,
                tc.payload->>'release_year' AS release_year
           FROM watches w LEFT JOIN tmdb_cache tc ON tc.tmdb_id = w.tmdb_id
          WHERE w.status = 'watched' AND w.tmdb_id IS NOT NULL
          ORDER BY w.tmdb_id, w.rating DESC NULLS LAST`
      ),
      pool.query(`SELECT payload FROM friend_watches WHERE friend_id = $1`, [req.params.id]),
    ]);

    const theirs = new Map();
    for (const row of theirsRes.rows) {
      const p = row.payload || {};
      if (p.tmdb_id && !theirs.has(p.tmdb_id)) {
        theirs.set(p.tmdb_id, { rating: p.rating ?? null, title: p.tmdb?.title, poster_url: p.tmdb?.poster_url });
      }
    }

    const films = [];
    for (const m of mineRes.rows) {
      const t = theirs.get(m.tmdb_id);
      if (!t) continue;
      films.push({
        tmdb_id: m.tmdb_id,
        title: m.title || t.title || `TMDB ${m.tmdb_id}`,
        poster_url: m.poster_url || t.poster_url || null,
        release_year: m.release_year || null,
        my_rating: m.rating ?? null,
        their_rating: t.rating ?? null,
      });
    }
    // Co-rated first, then by title.
    films.sort((a, b) => {
      const ar = a.my_rating != null && a.their_rating != null ? 0 : 1;
      const br = b.my_rating != null && b.their_rating != null ? 0 : 1;
      return ar - br || (a.title || '').localeCompare(b.title || '');
    });
    res.json(films);
  } catch (err) {
    logger.error({ err }, 'friend common films');
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/friends/:id — remove a friend. Their URL to us stops matching
// (row gone), we stop polling them, and cached data cascades away.
router.delete('/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM friends WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ deleted: req.params.id });
  } catch (err) {
    logger.error({ err }, 'delete friend');
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
