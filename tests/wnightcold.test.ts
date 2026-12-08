// The pure parts of the cold wnight flow: the contract feed's checks (core/contractfeed.ts), accepting wnight files by
// hash (cold/wnightfiles.ts) and the plan sponsor-submit shows for a wnight call (hot/contractplan.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectContractFeed, contractFeedAgeMinutes } from 'cold-crossing/contractfeed.js';
import { acceptWnightFiles } from 'cold-crossing/wnightfiles.js';
import { describeContractPlan, readCalls } from 'cold-crossing/contractplan.js';
import { keyLocationFor } from 'cold-crossing/coldcontract.js';
import { WNIGHT_PINS } from 'cold-crossing/wnightpins.js';
import { NIGHT, type TxDetails } from 'cold-crossing/txinfo.js';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const ADDR = WNIGHT_PINS.contracts.preprod!;
const feed = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: 'wnight-contract-feed', version: 1, network: 'preprod', contractAddress: ADDR, protocolVersion: 2001100,
    readAt: '2026-11-30T19:00:00.000Z', contractState: 'aa00', zswapChainState: 'bb', ledgerParameters: 'cc', ...over,
  });

test('contract feed: a good one is read, anything malformed or from another version is refused', () => {
  const f = inspectContractFeed(feed());
  assert.equal(f.contractAddress, ADDR);
  assert.equal(contractFeedAgeMinutes(f, new Date('2026-11-30T19:30:00.000Z')), 30);
  assert.throws(() => inspectContractFeed('{'), /not valid JSON/);
  assert.throws(() => inspectContractFeed(feed({ kind: 'midnight-zswap-feed' })), /not a wnight contract feed/);
  assert.throws(() => inspectContractFeed(feed({ version: 0 })), /version 0/);
  assert.throws(() => inspectContractFeed(feed({ contractAddress: 'xyz' })), /contract address/);
  assert.throws(() => inspectContractFeed(feed({ protocolVersion: 1000 })), /ledger 9/);
  assert.throws(() => inspectContractFeed(feed({ contractState: 'not hex' })), /contractState is not hex/);
  assert.throws(() => inspectContractFeed(feed({ readAt: 'yesterday' })), /read time/);
});

test('wnight files are accepted by hash only, whatever they are called', () => {
  const a = new Uint8Array([1, 2, 3]);
  const b = new Uint8Array([4, 5, 6]);
  const pins = { files: { 'deposit.prover': sha(a), 'redeem.prover': sha(b) }, contracts: {} };
  const r = acceptWnightFiles([['renamed.bin', a], ['other.bin', new Uint8Array([9])]], sha, pins);
  assert.deepEqual([...r.files.keys()], ['deposit.prover']);
  assert.deepEqual(r.rejected, ['other.bin']);
  assert.deepEqual(r.missing, ['redeem.prover']);
});

test('the pins cover every file a call needs, and key locations name the pinned verifier key', () => {
  for (const c of ['deposit', 'redeem']) for (const k of ['prover', 'verifier', 'bzkir']) assert.match(WNIGHT_PINS.files[`${c}.${k}` as never], /^[0-9a-f]{64}$/);
  assert.match(WNIGHT_PINS.files['contract.js'], /^[0-9a-f]{64}$/);
  assert.equal(keyLocationFor(ADDR, 'deposit', 'ab'.repeat(32)), `contract:${ADDR}/deposit?vk=${'ab'.repeat(32)}`);
});

const FROM = 'mn_addr_preprod1from';
const TO = 'mn_addr_preprod1to';
const now = new Date('2026-11-30T19:00:00.000Z');

test('plan of a cold deposit: the call, the NIGHT locked, the mint, the balance after', () => {
  const d: TxDetails = {
    inputs: [{ section: 'guaranteed', address: FROM, type: NIGHT, value: 4839_000000n, intentHash: '9e54089b'.padEnd(64, '0'), outputNo: 1 }],
    outputs: [{ section: 'guaranteed', address: FROM, type: NIGHT, value: 4838_000000n }],
    contractActions: 1,
    expires: new Date('2026-11-30T19:56:00.000Z'),
  };
  const snap = { address: FROM, available: new Map([[NIGHT, 14897_000000n]]), utxos: [{ intentHash: '9e54089b'.padEnd(64, '0'), outputNo: 1, type: NIGHT, value: 4839_000000n }] };
  const lines = describeContractPlan(d, [{ address: ADDR, entryPoint: 'deposit' }], { spends: 0, outputs: 1 }, ADDR, snap, now).join('\n');
  assert.match(lines, /Call: +wnight deposit, at .*\(the pinned wnight contract\)/);
  assert.match(lines, /Locks: +1000000 STAR \(1\.000000 NIGHT\) in the contract/);
  assert.match(lines, /Mints: +1000000 units \(1\.000000 wNIGHT\) as a shielded coin to the cold wallet/);
  assert.match(lines, /After: +14896000000 STAR/);
  assert.doesNotMatch(lines, /WARNING/);
});

test('plan of a cold redeem: the burn and the NIGHT the contract pays', () => {
  const d: TxDetails = { inputs: [], outputs: [{ section: 'guaranteed', address: TO, type: NIGHT, value: 1_000000n }], contractActions: 1 };
  const lines = describeContractPlan(d, [{ address: ADDR, entryPoint: 'redeem' }], { spends: 1, outputs: 1 }, ADDR, undefined, now).join('\n');
  assert.match(lines, /Burns: +wNIGHT from the cold wallet: 1 coin\(s\) spent/);
  assert.match(lines, /Pays: +mn_addr_preprod1to +1000000 STAR \(1\.000000 NIGHT\), from the contract/);
  assert.doesNotMatch(lines, /WARNING|From:/);
});

test('plan of a call to another contract warns', () => {
  const d: TxDetails = { inputs: [], outputs: [], contractActions: 1 };
  const lines = describeContractPlan(d, [{ address: 'ff'.repeat(32), entryPoint: 'drain' }], { spends: 0, outputs: 0 }, ADDR, undefined, now).join('\n');
  assert.match(lines, /WARNING: +this is not a pinned contract \(wnight or the bridge\)/);
});

test('readCalls reads address and entry point, as text or bytes', () => {
  const tx = { intents: new Map([[1, { actions: [{ address: ADDR, entryPoint: new TextEncoder().encode('redeem') }, { address: ADDR, entryPoint: 'deposit' }] }]]) };
  assert.deepEqual(readCalls(tx), [{ address: ADDR, entryPoint: 'redeem' }, { address: ADDR, entryPoint: 'deposit' }]);
});
