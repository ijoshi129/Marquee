const assert = require('node:assert/strict');
const { test, afterEach } = require('./harness');
const fed = require('../services/federation');
const tailcat = require('../services/tailcat');

const ADDR = 'tcpGFwWCBS_3-UMUZjA5FPYrmgeQHoFJrU-PWpPxeZbKr27WyAbmFrWCAM2lJJeh_ubLc3sERsCYW4qX4YNcItrxD0';
const TOKEN = 'a'.repeat(43);
const savedEnv = { ...process.env };

afterEach(() => {
  for (const k of ['FEDERATION_ENABLED']) {
    if (k in savedEnv) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
});

test('parseFriendUrl: takes a tailcat link and keeps the address case', () => {
  assert.equal(
    fed.parseFriendUrl(`  tailcat://${ADDR}/api/federation/${TOKEN}/ `),
    `tailcat://${ADDR}/api/federation/${TOKEN}`
  );
});

test('parseFriendUrl: refuses a tailcat link with a bad address or path', () => {
  assert.equal(fed.parseFriendUrl(`tailcat://evil.example.com/api/federation/${TOKEN}`), null);
  assert.equal(fed.parseFriendUrl(`tailcat://${ADDR}:80/api/federation/${TOKEN}`), null);
  assert.equal(fed.parseFriendUrl(`tailcat://${ADDR}/api/watches`), null);
  assert.equal(fed.parseFriendUrl(`tailcat://${ADDR}/api/federation/short`), null);
});

test('parseFriendUrl: refuses web links', () => {
  assert.equal(fed.parseFriendUrl(`https://fed.example.com/api/federation/${TOKEN}`), null);
  assert.equal(fed.parseFriendUrl(`http://10.0.0.5:3000/api/federation/${TOKEN}`), null);
  assert.equal(fed.parseFriendUrl(`ftp://x.example.com/api/federation/${TOKEN}`), null);
});

test('myUrlFor: no link and no minting while the helper is not running', () => {
  assert.equal(fed.myUrlFor(TOKEN), null);
  assert.equal(fed.canMint(), false);
});

test('proxiedUrl: explains why a tailcat link cannot be followed here', () => {
  const url = `tailcat://${ADDR}/api/federation/${TOKEN}/feed`;
  delete process.env.FEDERATION_ENABLED;
  assert.throws(() => tailcat.proxiedUrl(url), /not turned on/);
  process.env.FEDERATION_ENABLED = '1';
  assert.throws(() => tailcat.proxiedUrl(url), /not running/);
  assert.throws(() => tailcat.proxiedUrl('tailcat://bad/x'), /bad tailcat address/);
});

test('fetchWithTimeout: a tailcat link fails as unreachable, not as an HTTP answer', async () => {
  const { fetchWithTimeout } = require('../services/http');
  delete process.env.FEDERATION_ENABLED;
  await assert.rejects(
    fetchWithTimeout(`tailcat://${ADDR}/api/federation/${TOKEN}/feed`),
    /not turned on/
  );
});
