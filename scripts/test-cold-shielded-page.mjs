// Drives dist/cold-shielded-page.html in headless Chromium, the way a person would, and checks what comes out with the
// Node code. Run with `npm run test:shieldedpage` after `npm run build` (which builds the page). Needs Chromium, the key
// files in prover-keys/ (npm run fetch:prover-keys) and wnight/ (npm run copy:wnight); without them the proving step is
// skipped. Every key is random and thrown away; the snapshot is made up; the contract feed is a stand-in at the pinned
// address with the pinned verifier keys (made here, as the contract's own code makes it), so a full wrap is built and
// proved in the page, about 3 to 5 minutes. The zswap feed is a real, old Preprod one (tests/fixtures). Nothing here
// touches a network: the test fails if the page requests anything but its own file.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as L from '@midnightntwrk/ledger-v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { startBrowser } from './cdp.mjs';
import { deriveShieldedColdKeys } from '../dist/shieldedpage/keys.js';
import { planNight, verifyDeposit } from '../dist/shieldedpage/core.js';
import { checkFinalWith } from '../dist/wnightfiles.js';
import { WNIGHT_PINS } from '../dist/wnightpins.js';
import { fromHex, toHex } from '../dist/hex.js';
import { encodeFrames } from '../dist/mqr.js';

const NIGHT = '0'.repeat(64);
const network = 'preprod';
const pageUrl = pathToFileURL(resolve('dist/cold-shielded-page.html')).href;
const ADDRESS = WNIGHT_PINS.contracts[network];
const keyFiles = [
  ...(existsSync('prover-keys') ? readdirSync('prover-keys').map((f) => resolve('prover-keys', f)) : []),
  ...(existsSync('wnight') ? readdirSync('wnight').map((f) => resolve('wnight', f)) : []),
];
const canProve = keyFiles.length >= 16;

// ---------- test data ----------

const phrase = generateMnemonic(wordlist, 256);
const passphrase = 'shielded page Test ';
const own = deriveShieldedColdKeys(L, phrase, passphrase, network);

const snapshot = JSON.stringify({
  version: 'v2',
  writtenBy: 'v2',
  publicKey: { publicKey: own.unshielded.publicKey, addressHex: own.unshielded.addressHex, address: own.unshielded.address },
  state: {
    availableUtxos: [
      [80_000_000n, NIGHT],
      [3_000_000n, NIGHT],
      [700_000n, NIGHT],
    ].map(([value, type], i) => ({
      utxo: { value: value.toString(), owner: own.unshielded.address, type, intentHash: toHex(randomBytes(32)), outputNo: i },
      meta: { ctime: '2026-11-06T22:22:54.000Z', registeredForDustGeneration: false },
    })),
    pendingUtxos: [],
  },
  protocolVersion: '2001100',
  appliedId: '737342',
  networkId: network,
});

/** wnight's state as a deploy leaves it, at `address`, with the verifier keys from the bundle's wnight/. */
const contractFeed = async (address) => {
  const managed = resolve('packages/contract/src/managed/wnight');
  const { Contract } = await import(pathToFileURL(join(managed, 'contract', 'index.js')).href);
  const contract = new Contract({});
  const keys = L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
  const init = await contract.initialState(R.createConstructorContext(undefined, keys.coinPublicKey));
  keys.clear();
  const state = init.currentContractState;
  for (const c of ['deposit', 'redeem']) {
    const op = new R.ContractOperation();
    op.verifierKey = new Uint8Array(readFileSync(join(managed, 'keys', `${c}.verifier`)));
    state.setOperation(c, op);
  }
  return JSON.stringify({
    kind: 'wnight-contract-feed',
    version: 1,
    network,
    contractAddress: address,
    protocolVersion: 2001100,
    readAt: new Date().toISOString(),
    contractState: toHex(L.ContractState.deserialize(state.serialize()).serialize()),
    zswapChainState: toHex(new L.ZswapChainState().serialize()),
    ledgerParameters: toHex(L.LedgerParameters.initialParameters().serialize()),
  });
};

const steps = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  await fn();
  steps.push(name);
  console.log(`ok - ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
};

// ---------- the run ----------

const b = await startBrowser();
const { cdp, page, type, click, text, visible, locked, until, banner, chooseFiles, requests, problems } = b;
try {
  await cdp('Page.navigate', { url: pageUrl });
  await until(`(document.getElementById('derive') && !document.getElementById('derive').disabled) || !document.getElementById('fatal').hidden`, 'the page to start', 120_000);

  await step('loads offline: only its own file is requested; the ledger, both provers and the contract runtime start', async () => {
    assert.equal(await banner('fatal'), '');
    assert.deepEqual(requests, [pageUrl]);
    assert.equal(await locked('s2'), true);
  });

  await step('the page cannot reach a network (its security policy refuses)', async () => {
    assert.match(await page(`fetch('http://127.0.0.1:9/').then(() => 'reached', (e) => 'refused: ' + e.message)`), /^refused/);
    const socket = await page(`new Promise((ok) => { try { const s = new WebSocket('ws://127.0.0.1:9/'); s.onopen = () => ok('reached'); s.onerror = () => ok('refused'); } catch (e) { ok('refused: ' + e.message); } })`);
    assert.match(socket, /^refused/);
    problems.length = 0;
    requests.length = 0;
  });

  await step('a wrong phrase is refused', async () => {
    await type('phrase', 'abandon abandon abandon');
    await click('derive');
    assert.match(await banner('keysErr'), /Not a valid BIP-39/);
  });

  await step('derives the same unshielded and shielded addresses as the Node code', async () => {
    await type('phrase', phrase);
    await type('pass', passphrase);
    await click('derive');
    assert.equal(await banner('keysErr'), '');
    assert.equal(await text('kAddress'), own.unshielded.address);
    assert.equal(await text('kShielded'), own.shieldedAddress);
    assert.match(own.shieldedAddress, /^mn_shield-addr_preprod1/);
    assert.equal(await locked('s2'), false);
  });

  await step('key files are accepted by hash only; each flow says what it still needs', async () => {
    const junk = join(mkdtempSync(join(tmpdir(), 'shielded-page-')), 'output.prover');
    writeFileSync(junk, randomBytes(1000));
    await chooseFiles('keyFiles', [junk]);
    await until(`document.getElementById('keysStatus').textContent.startsWith('Read 1')`, 'the junk file to be read');
    assert.match(await banner('keyErr'), /Not used .*output\.prover/);
    assert.match(await text('keyChecks'), /Send shielded: still needs .*spend\.prover/);
    if (!canProve) return;
    await chooseFiles('keyFiles', keyFiles);
    await until(`document.getElementById('keysStatus').textContent.startsWith('Read ${keyFiles.length - 2}')`, 'the key files to be read', 120_000);
    const checks = await text('keyChecks');
    for (const f of ['Send shielded', 'Wrap', 'Redeem']) assert.match(checks, new RegExp(`${f}: all key files loaded`));
  });

  await step('the zswap feed is read and rebuilt here; a stranger finds no coins in it', async () => {
    await type('inText', readFileSync('tests/fixtures/zswap-feed-preprod.json', 'utf8'));
    await click('inCheck');
    assert.equal(await banner('inErr'), '');
    const z = await text('zswapChecks');
    assert.match(z, /rebuilds to the tip's root \(block 3578384\)/);
    assert.match(z, /no shielded coins for this wallet/);
  });

  await step('a contract feed for another contract is refused', async () => {
    await type('inText', await contractFeed('ff'.repeat(32)));
    await click('inCheck');
    assert.match(await banner('inErr'), /not the pinned wnight contract e90a10bc.*Refusing/);
    assert.match(await text('contractChecks'), /Not loaded/);
  });

  await step('the contract feed and the snapshot are told apart and checked, also as QR frames', async () => {
    const feed = await contractFeed(ADDRESS);
    const { frames } = encodeFrames('contractfeed', new TextEncoder().encode(feed), 1000);
    await type('inText', frames.join('\n'));
    await click('inCheck');
    assert.equal(await banner('inErr'), '');
    assert.match(await text('contractChecks'), /Joined \d+ MQR1 frame\(s\).*pinned wnight contract on preprod/s);
    await type('inText', snapshot);
    await click('inCheck');
    assert.equal(await banner('inErr'), '');
    assert.match(await text('snapChecks'), /NIGHT: 83\.700000 in 3 coin\(s\)/);
    await type('inText', '{"kind":"something else"}');
    await click('inCheck');
    assert.match(await banner('inErr'), /not a snapshot .*, a zswap feed .* or a contract feed/);
  });

  await step('a send and a redeem from an old feed are refused at review', async () => {
    await page(`document.querySelector('input[name=flow][value=redeem]').click()`);
    await type('amount', '1000000');
    await click('review');
    assert.match(await banner('planErr'), /too old|less than/);
    await page(`document.querySelector('input[name=flow][value=send]').click()`);
    await click('review');
    assert.match(await banner('planErr'), /no coins|too old|not a valid Midnight address/);
  });

  let started = 0;
  await step('wrap: the review shows the lock, the coins, the change and the mint', async () => {
    await page(`document.querySelector('input[name=flow][value=wrap]').click()`);
    await type('amount', '1,500,000');
    assert.equal(await text('amountEcho'), '= 1.500000 NIGHT');
    await click('review');
    assert.equal(await banner('planErr'), '');
    const plan = await text('planKv');
    assert.match(plan, /Locks1500000 STAR \(1\.500000 NIGHT\) in the contract/);
    assert.match(plan, /NIGHT coins2 \(0\.700000 \+ 3\.000000 NIGHT\), change 2\.200000 NIGHT back to this wallet/);
    assert.match(plan, /Mints1\.500000 wNIGHT/);
    assert.equal(await locked('s5'), false);
    await type('confirm', 'send');
    await click('prove');
    assert.match(await banner('proveErr'), /Type SEND/);
  });

  if (canProve) {
    await step('wrap: built and proved in the page; Node checks the proofs, the signature, the mint and the NIGHT inputs', async () => {
      await type('confirm', 'SEND');
      started = Date.now();
      await click('prove');
      await until(`!document.getElementById('txOut').hidden || !document.getElementById('proveErr').hidden`, 'the wrap to be proved', 15 * 60_000);
      assert.equal(await banner('proveErr'), '');
      const hex = await text('txHex');
      const final = L.Transaction.deserialize('signature', 'proof', 'binding', fromHex(hex));
      const color = R.rawTokenType((await import(pathToFileURL(resolve('packages/contract/src/managed/wnight/contract/index.js')).href)).pureCircuits.wnightDomain(), ADDRESS);
      checkFinalWith(L, final, network, new Map([[color, -1_500_000n]]));
      const info = { utxos: JSON.parse(snapshot).state.availableUtxos.map((u) => ({ ...u.utxo, value: BigInt(u.utxo.value) })) };
      const ttl = [...final.intents.values()][0].ttl;
      assert.ok(Math.abs(ttl.getTime() - (started + 60 * 60_000)) < 10 * 60_000, 'expires about 60 minutes after proving started');
      verifyDeposit(L, final, { address: ADDRESS, plan: planNight(info, 1_500_000n), keys: own.unshielded, ttl });
      assert.match(await text('txPlan'), /Wrap: +1\.500000 NIGHT into wNIGHT/);
      console.log(`    proved in ${((Date.now() - started) / 1000).toFixed(0)} s; ${hex.length / 2} bytes`);
    });
  } else console.log('skip - proving (prover-keys/ and wnight/ not both present)');

  await step('editing the phrase forgets the keys, the inputs and the plan', async () => {
    await type('pass', 'another');
    assert.equal(await visible('keysOut'), false);
    assert.equal(await locked('s2'), true);
    assert.equal(await locked('s5'), true);
    assert.equal(await visible('txOut'), false);
    assert.match(await text('contractChecks'), /Not loaded/);
  });

  await step('through all of it: no request, no script error, nothing kept in browser storage', async () => {
    assert.deepEqual(requests, []);
    assert.deepEqual(problems, []);
    assert.equal(await page(`(() => { try { return localStorage.length + sessionStorage.length; } catch { return 0; } })()`), 0);
    assert.equal(await page(`document.cookie`), '');
  });

  console.log(`\n${steps.length} steps passed.`);
} catch (e) {
  console.error(`\nFAILED after ${steps.length} step(s): ${e.stack ?? e}`);
  if (problems.length) console.error(`Page problems:\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
} finally {
  b.close();
}
