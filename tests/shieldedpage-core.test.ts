// The cold shielded page's pure parts (packages/cold/src/shieldedpage/core.ts): telling the three inputs apart, from
// text or QR frames, and choosing the wrap's NIGHT coins. The parts that need the SDK are in tests-sdk/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identifyInput, planNight } from 'cold-crossing/shieldedpage/core.js';
import { encodeFrames } from 'cold-crossing/mqr.js';

const zswap = readFileSync(new URL('../../tests/fixtures/zswap-feed-preprod.json', import.meta.url), 'utf8');
const contract = JSON.stringify({ kind: 'wnight-contract-feed', version: 1, network: 'preprod' });
const snapshot = JSON.stringify({ version: 'v2', publicKey: {}, state: {} });
const NIGHT = '0'.repeat(64);

test('the three inputs are told apart by their content, as text or as QR frames of the right kind', () => {
  assert.equal(identifyInput(zswap).kind, 'zswap');
  assert.equal(identifyInput(contract).kind, 'contract');
  assert.equal(identifyInput(snapshot).kind, 'snapshot');
  const framed = (kind: string, text: string) => encodeFrames(kind, new TextEncoder().encode(text), 1000).frames.join('\n');
  const z = identifyInput(framed('zswapfeed', zswap));
  assert.equal(z.kind, 'zswap');
  assert.equal(z.json, zswap);
  assert.match(z.note, /Joined \d+ MQR1 frame\(s\)/);
  assert.equal(identifyInput(framed('contractfeed', contract)).kind, 'contract');
  assert.throws(() => identifyInput(framed('snapshot', contract)), /frames say "snapshot" but the content is a contract feed/);
  assert.throws(() => identifyInput(framed('tx', contract)), /carry "tx", which this page does not read/);
  assert.throws(() => identifyInput('not json'), /not JSON/);
  assert.throws(() => identifyInput('{"kind":"midnight-other"}'), /not a snapshot/);
  assert.throws(() => identifyInput('x'.repeat(20 * 2 ** 20)), /too large/);
});

test('the wrap takes the smallest NIGHT coins first, other tokens never', () => {
  const coin = (value: bigint, type = NIGHT, n = 0) => ({ intentHash: String(n).padStart(64, '0'), outputNo: n, type, value });
  const info = { utxos: [coin(80n, NIGHT, 1), coin(3n, NIGHT, 2), coin(7n, NIGHT, 3), coin(1000n, 'c0'.repeat(32), 4)] };
  assert.deepEqual(planNight(info, 5n).inputs.map((c) => c.value), [3n, 7n]);
  assert.equal(planNight(info, 5n).change, 5n);
  assert.equal(planNight(info, 10n).change, 0n);
  assert.deepEqual(planNight(info, 11n).inputs.map((c) => c.value), [3n, 7n, 80n]);
  assert.throws(() => planNight(info, 91n), /holds 90 STAR of NIGHT, less than 91/);
  assert.throws(() => planNight(info, 0n), /positive/);
});
