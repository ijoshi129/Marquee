const crypto = require('node:crypto');
const { pool } = require('../db');
const { fetchWithTimeout } = require('./http');
const tailcat = require('./tailcat');

// 256-bit URL-safe secret — the token embedded in a capability URL.
function generateSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

// Shape of a generateSecret() token as it appears in a URL path. Checked before
// hashing so junk paths are rejected cheaply.
const TOKEN_RX = /^[A-Za-z0-9_-]{40,50}$/;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Constant-time compare of two hex digests. Lengths are fixed (sha256), but
// timingSafeEqual still throws on mismatched lengths, so guard for safety.
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Seed this instance's identity once. display_name comes from env on first
// boot; later edits live in the row and aren't overwritten.
async function ensureIdentity() {
  const name = process.env.INSTANCE_NAME || 'Marquee';
  await pool.query(
    `INSERT INTO federation_identity (id, display_name)
     VALUES (TRUE, $1)
     ON CONFLICT (id) DO NOTHING`,
    [name]
  );
  return getIdentity();
}

async function getIdentity() {
  const { rows } = await pool.query(`SELECT * FROM federation_identity WHERE id = TRUE`);
  return rows[0] || null;
}

async function ensureSettings() {
  await pool.query(
    `INSERT INTO federation_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING`
  );
  return getSettings();
}

async function getSettings() {
  const { rows } = await pool.query(`SELECT * FROM federation_settings WHERE id = TRUE`);
  return rows[0] || null;
}

// Federation is "on" once the owner has set up an instance name. Used to
// fail-closed the friend-facing API and to no-op the sync worker otherwise.
function isEnabled() {
  return process.env.FEDERATION_ENABLED === '1' || process.env.FEDERATION_ENABLED === 'true';
}

// Validate an owner-pasted capability URL: tailcat://<address>/api/federation/<token>
// and nothing else. Returns the normalized URL string, or null.
function parseFriendUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'tailcat:' || !tailcat.ADDR_RX.test(url.host)) return null;
  const m = url.pathname.match(/^\/api\/federation\/([^/]+)\/?$/);
  if (!m || !TOKEN_RX.test(m[1])) return null;
  return `tailcat://${url.host}/api/federation/${m[1]}`;
}

// Our URL for a friend holding this token, or null until the helper is up.
function myUrlFor(token) {
  return tailcat.myUrlFor(token);
}

function canMint() {
  return Boolean(tailcat.myAddress());
}

const PING_DEBOUNCE_MS = 400;
const PING_TIMEOUT_MS = 5000;
let pingTimer = null;

async function pingFriend(friend) {
  try {
    await fetchWithTimeout(`${friend.friend_url}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'ping' }),
    }, PING_TIMEOUT_MS);
  } catch {
    // Best-effort liveness; the periodic poll is the backstop.
  }
}

// Push our own capability URL back to a friend whose URL we just accepted, so
// the connection becomes two-way without them pasting anything. Sent over the
// URL they gave us (which authenticates us to them); they fill their empty slot.
// Best-effort — if it doesn't land, the manual paste path still works.
const CONNECT_TIMEOUT_MS = 5000;
async function sendConnect(friendUrl, myUrl) {
  try {
    await fetchWithTimeout(`${friendUrl}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'connect', friend_url: myUrl }),
    }, CONNECT_TIMEOUT_MS);
  } catch {
    // Reciprocation is a convenience; the owner can still paste our URL by hand.
  }
}

// Tell every reachable friend "I changed — pull me now", debounced so a burst
// of edits collapses into one round of pings. Fire-and-forget; safe to call often.
function notifyFriends() {
  if (!isEnabled() || pingTimer) return;
  pingTimer = setTimeout(async () => {
    pingTimer = null;
    try {
      const { rows } = await pool.query(
        `SELECT friend_url FROM friends WHERE friend_url LIKE 'tailcat://%'`
      );
      await Promise.allSettled(rows.map((f) => pingFriend(f)));
    } catch {
      // ignore — the backstop poll will catch up
    }
  }, PING_DEBOUNCE_MS);
}

module.exports = {
  generateSecret,
  TOKEN_RX,
  sha256,
  safeEqualHex,
  ensureIdentity,
  getIdentity,
  ensureSettings,
  getSettings,
  isEnabled,
  parseFriendUrl,
  myUrlFor,
  canMint,
  notifyFriends,
  sendConnect,
};
