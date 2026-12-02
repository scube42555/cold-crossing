// Drives dist/cold-page.html in headless Chromium, the way a person would, and checks what comes out with the Node code.
// Run with `npm run test:page` after `npm run build` (which builds the page). Needs Chromium, the key files in
// prover-keys/ (npm run fetch:prover-keys) and wnight/ (npm run copy:wnight); without them the proving step is skipped.
// Unshielded transfers are signed and checked in full (no key files needed). Every key is random and thrown away; the
// snapshots are made up; the contract feed is a stand-in at the pinned
// address with the pinned verifier keys (made here, as the contract's own code makes it), so a full wrap is built and
// proved in the page, about 3 to 5 minutes. The zswap feed is a real, old Preprod one (tests/fixtures). Nothing here
// touches a network: the test fails if the page requests anything but its own file.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as L from '@midnightntwrk/ledger-v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { startBrowser } from './cdp.mjs';
import { fakeCameraArgs, writeFakeCamera } from './fake-camera.mjs';
import { deriveShieldedColdKeys } from '../dist/coldpage/shieldedkeys.js';
import { planNight, verifyDeposit } from '../dist/coldpage/shielded.js';
import { checkFinalWith } from '../dist/wnightfiles.js';
import { WNIGHT_PINS } from '../dist/wnightpins.js';
import { fromHex, toHex } from '../dist/hex.js';
import { decodeMqrText, encodeFrames, sha256hex } from '../dist/mqr.js';
import { checkSnapshot, coldPublicJson, encodeAddress, planTransfer, verifyBuilt } from '../dist/coldpage/core.js';
import { deriveColdKeys } from '../dist/coldpage/keys.js';

const NIGHT = '0'.repeat(64);
const TOKEN = 'c0'.repeat(32);
const network = 'preprod';
const pageUrl = pathToFileURL(resolve('dist/cold-page.html')).href;
const ADDRESS = WNIGHT_PINS.contracts[network];
const keyFiles = [
  ...(existsSync('prover-keys') ? readdirSync('prover-keys').map((f) => resolve('prover-keys', f)) : []),
  ...(existsSync('wnight') ? readdirSync('wnight').map((f) => resolve('wnight', f)) : []),
];
const canProve = keyFiles.length >= 16;

// ---------- test data ----------

const phrase = generateMnemonic(wordlist, 256);
const passphrase = 'cold page Test ';
const own = deriveShieldedColdKeys(L, phrase, passphrase, network);
const recipientHex = toHex(randomBytes(32));
const recipient = encodeAddress(network, recipientHex);

const snapshotOf = (keys, coins, overrides = {}) =>
  JSON.stringify({
    version: 'v2',
    writtenBy: 'v2',
    publicKey: { publicKey: keys.publicKey, addressHex: keys.addressHex, address: keys.address },
    state: {
      availableUtxos: coins.map(([value, type], i) => ({
        utxo: { value: value.toString(), owner: keys.address, type, intentHash: toHex(randomBytes(32)), outputNo: i },
        meta: { ctime: '2026-11-06T22:22:54.000Z', registeredForDustGeneration: false },
      })),
      pendingUtxos: [],
    },
    protocolVersion: '2001100',
    appliedId: '737342',
    networkId: network,
    ...overrides,
  });
// For the unshielded transfers: NIGHT and another token.
const coins = [
  [4_998_500_000n, NIGHT],
  [80_000_000n, NIGHT],
  [70n, TOKEN],
  [40n, TOKEN],
];
const transferSnapshot = snapshotOf(own.unshielded, coins);
// For the wrap.
const snapshot = snapshotOf(own.unshielded, [
  [80_000_000n, NIGHT],
  [3_000_000n, NIGHT],
  [700_000n, NIGHT],
]);

/** Check an unshielded transfer the page signed against a plan worked out here, and return its decoded details. */
const checkTx = (hex, want, ttlMinutes, signedAt) => {
  assert.match(hex, /^(?:[0-9a-f]{2})+$/);
  const bytes = fromHex(hex);
  const tx = L.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  const ttl = [...tx.intents.values()][0].ttl;
  const expected = signedAt + ttlMinutes * 60_000;
  assert.ok(Math.abs(ttl.getTime() - expected) < 60_000, `expiry ${ttl.toISOString()} is ${ttlMinutes} minutes after signing`);
  const info = checkSnapshot(transferSnapshot, { network, address: own.unshielded.address });
  const plan = planTransfer(info, { ...want, ownAddressHex: own.unshielded.addressHex });
  return verifyBuilt(L, bytes, { network, keys: own.unshielded, plan, ttl });
};
const read = async (textIn) => {
  await type('inText', textIn);
  await click('inCheck');
  return banner('inErr');
};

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

// The fake camera: a QR code that is not a frame, then the transfer snapshot's frames.
const cameraDir = mkdtempSync(join(tmpdir(), 'cold-page-camera-'));
process.on('exit', () => rmSync(cameraDir, { recursive: true, force: true }));
const cameraFrames = encodeFrames('snapshot', Buffer.from(transferSnapshot)).frames;
const camera = writeFakeCamera(join(cameraDir, 'camera.y4m'), [
  { text: 'just a QR code', tenths: 30 },
  ...cameraFrames.map((text) => ({ text, tenths: 6 })),
]);
const b = await startBrowser({ args: fakeCameraArgs(camera) });
const { cdp, page, type, click, text, visible, locked, until, banner, chooseFiles, requests, problems } = b;
try {
  await cdp('Page.navigate', { url: pageUrl });
  await until(`document.getElementById('derive')?.disabled === false || document.getElementById('fatal')?.hidden === false`, 'the page to start', 120_000);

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
    assert.equal(await visible('keysOut'), false);
  });

  await step('mainnet needs the box ticked', async () => {
    await type('phrase', phrase);
    await type('network', 'mainnet');
    await click('derive');
    assert.match(await banner('keysErr'), /Mainnet moves real funds/);
    assert.equal(await visible('keysOut'), false);
    await type('network', network);
  });

  await step('derives the same unshielded and shielded addresses as the Node code', async () => {
    await type('phrase', `  ${phrase.toUpperCase()} `);
    await type('pass', passphrase);
    await click('derive');
    assert.equal(await banner('keysErr'), '');
    assert.equal(await text('kAddress'), own.unshielded.address);
    assert.equal(await text('kShielded'), own.shieldedAddress);
    assert.match(own.shieldedAddress, /^mn_shield-addr_preprod1/);
    assert.equal(await locked('s2'), false);
    // Without the passphrase it is another wallet.
    assert.notEqual(deriveColdKeys(L, phrase, '', network).address, own.unshielded.address);
  });

  await step('gives cold-public.json for the hot machine, as the cold page does (text, download, QR kind pubkey)', async () => {
    assert.equal(await text('public'), coldPublicJson(network, own.unshielded));
    assert.ok(await page(`document.getElementById('publicDl').href.startsWith('blob:')`));
    await click('publicQr');
    const box = await text('publicQrBox');
    assert.match(box, /cold-public\.json: MQR1 kind "pubkey"/);
    // The digest the hot side prints for what it rebuilds: the same bytes as the file.
    assert.ok(box.includes(`SHA-256: ${sha256hex(Buffer.from(coldPublicJson(network, own.unshielded))).slice(0, 16)}...`));
    assert.ok(await page(`document.querySelector('#publicQrBox svg') !== null`));
    const back = decodeMqrText(await page(`document.querySelector('#publicQrBox pre').textContent`));
    assert.equal(back.kind, 'pubkey');
    assert.equal(back.payload.toString('utf8'), coldPublicJson(network, own.unshielded));
    // A held Enter or Space presses the button over and over: the running sequence carries on, same session, no rebuild.
    const shown = await page(`document.querySelector('#publicQrBox pre').textContent`);
    await page(`for (let i = 0; i < 30; i++) document.getElementById('publicQr').click()`);
    assert.equal(await page(`document.querySelector('#publicQrBox pre').textContent`), shown);
  });

  // ---------- unshielded transfer: no key files

  await step('unshielded: refuses a snapshot for another network, another wallet, ledger 8, no coins, or not a snapshot', async () => {
    const stranger = deriveColdKeys(L, generateMnemonic(wordlist, 256), '', network);
    for (const [bad, pattern] of [
      [snapshotOf(own.unshielded, coins, { networkId: 'mainnet' }), /for network "mainnet" but this page is set to "preprod"/],
      [snapshotOf(stranger, coins), /not this wallet's address/],
      [snapshotOf(own.unshielded, coins, { protocolVersion: '1000300', writtenBy: 'v1' }), /below 2000000/],
      [snapshotOf(own.unshielded, []), /holds no coins/],
      ['{"hello": 1}', /not a snapshot \(hot-watch\)/],
      ['<script>alert(1)</script>', /not JSON/],
      [encodeFrames('tx', Buffer.from('abcd')).frames.join('\n'), /carry "tx", which this page does not read/],
    ]) {
      assert.match(await read(bad), pattern);
      assert.match(await text('snapChecks'), /Not loaded/);
    }
    assert.equal(await page(`document.getElementById('review').disabled`), true);
    assert.match(await banner('planErr'), /needs the snapshot \(cold-unshielded\.snapshot\.json\)/);
  });

  await step('the camera reads the snapshot\'s QR codes, names what it ignores, and fills a square per frame', async () => {
    await click('camBtn');
    await until(`/not an MQR1 transfer frame/.test(document.getElementById('camWarn').textContent)`, 'the warning for a QR code that is not a frame', 20_000);
    assert.match(await text('camStatus'), /Scanning \(camera 640×480\)… no transfer frame yet; QR codes read: [1-9]/);
    await until(`document.getElementById('camBox').hidden`, 'every frame', 60_000);
    assert.equal(await banner('inErr'), '');
    assert.equal(await page(`document.querySelectorAll('#camGrid span.got').length`), cameraFrames.length);
    assert.ok((await text('snapChecks')).includes(`SHA-256: ${sha256hex(Buffer.from(transferSnapshot)).slice(0, 16)}...`));
  });

  await step('unshielded: accepts the snapshot as MQR1 frames made by Node (kind snapshot), and as plain JSON', async () => {
    const { frames } = encodeFrames('snapshot', Buffer.from(transferSnapshot));
    assert.ok(frames.length > 1);
    assert.equal(await read([...frames].reverse().join('\n')), '');
    const checks = await text('snapChecks');
    assert.match(checks, /ledger 9: protocol version 2001100/);
    // The same value qr-send prints for the snapshot file.
    assert.ok(checks.includes(`SHA-256: ${sha256hex(Buffer.from(transferSnapshot)).slice(0, 16)}...`));
    assert.match(checks, /NIGHT: 5078500000 STAR \(5078\.500000 NIGHT\) in 2 coin\(s\)/);
    assert.equal(await page(`document.getElementById('token').options.length`), 2);
    assert.equal(await page(`document.getElementById('token').value`), NIGHT);
    assert.equal(await read(transferSnapshot), '');
    assert.equal(await page(`document.getElementById('review').disabled`), false);
    assert.match(await text('keyChecks'), /Unshielded transfer: needs no key files/);
  });

  await step('unshielded: refuses a bad recipient, a bad amount, too much, and a bad validity', async () => {
    const tryPlan = async (to, amount, ttl) => {
      await type('to', to);
      await type('amount', amount);
      await type('ttl', ttl);
      await click('review');
      assert.equal(await locked('s5'), true);
      return banner('planErr');
    };
    assert.match(await tryPlan(encodeAddress('mainnet', recipientHex), '1000000', '120'), /mainnet address, but this page is set to preprod/);
    assert.match(await tryPlan(recipient.slice(0, -1) + (recipient.endsWith('q') ? 'p' : 'q'), '1000000', '120'), /not a valid Midnight address/);
    assert.match(await tryPlan(recipient, '1.5', '120'), /positive whole number/);
    assert.match(await tryPlan(recipient, '1,2', '120'), /positive whole number/);
    assert.match(await tryPlan(recipient, '5078500001', '120'), /holds only 5078500000/);
    assert.match(await tryPlan(recipient, '1000000', '0'), /whole number of minutes/);
  });

  await step('unshielded: review shows the plan and the coins; nothing is signed without SEND', async () => {
    await type('to', recipient);
    await type('amount', '1,000,000');
    await type('ttl', '90');
    assert.equal(await text('amountEcho'), '= 1.000000 NIGHT');
    await click('review');
    assert.equal(await banner('planErr'), '');
    assert.equal(await locked('s5'), false);
    const plan = await text('planKv');
    assert.ok(plan.includes(recipient) && plan.includes(own.unshielded.address));
    assert.match(plan, /1000000 STAR \(1\.000000 NIGHT\)/);
    assert.match(plan, /79000000 STAR \(79\.000000 NIGHT\) \(returns to the From address\)/);
    assert.match(plan, /90 minutes after you sign/);
    assert.match(await text('planCoins'), /80000000 STAR/);
    assert.equal(await text('prove'), 'Sign');
    assert.equal(await visible('proveNote'), false);
    for (const wrong of ['', 'send', 'SIGN', 'SEND!']) {
      await type('confirm', wrong);
      await click('prove');
      assert.match(await banner('proveErr'), /Type SEND/);
      assert.equal(await visible('txOut'), false);
    }
  });

  let firstHex;
  await step('unshielded: SEND signs; the transaction is exactly the plan, checked by the Node code', async () => {
    const signedAt = Date.now();
    await type('confirm', 'SEND');
    await click('prove');
    await until(`!document.getElementById('txOut').hidden || !document.getElementById('proveErr').hidden`, 'the signature');
    assert.equal(await banner('proveErr'), '');
    firstHex = await text('txHex');
    const details = checkTx(firstHex, { tokenType: NIGHT, amount: 1_000_000n, recipientHex }, 90, signedAt);
    assert.deepEqual(details.inputs.map((i) => [i.section, i.value]), [['fallible', 80_000_000n]]);
    assert.ok(details.outputs.some((o) => o.address === recipient && o.value === 1_000_000n));
    const shown = await text('txPlan');
    assert.ok(shown.includes(`To:       ${recipient}  1000000 STAR (1.000000 NIGHT)`));
    assert.ok(shown.includes(`Change:   ${own.unshielded.address}  79000000 STAR (79.000000 NIGHT)`));
    assert.match(await text('txBanner'), /^Signed\./);
    assert.equal(await page(`document.getElementById('confirm').value`), '');
  });

  await step('unshielded: tx.hex as QR frames decodes in Node (kind tx) to the same hex', async () => {
    const back = decodeMqrText(await page(`document.querySelector('#txQrBox pre').textContent`));
    assert.equal(back.kind, 'tx');
    assert.equal(back.payload.toString('utf8'), firstHex);
    assert.ok((await text('txQrBox')).includes(`SHA-256: ${sha256hex(back.payload).slice(0, 16)}...`));
    assert.match(await page(`document.getElementById('txDl').href`), /^blob:/);
  });

  await step('unshielded: changing the amount hides the signed transfer; a second one from the same snapshot is flagged', async () => {
    await type('amount', '2000000');
    assert.equal(await visible('txOut'), false);
    assert.equal(await locked('s5'), true);
    assert.equal(await text('txHex'), '');
    await click('review');
    assert.match(await text('planWarn'), /already built from these inputs/);
  });

  await step('unshielded: another token goes in the guaranteed part and spends only that token', async () => {
    await type('token', TOKEN);
    await type('amount', '50');
    await type('ttl', '120');
    await click('review');
    assert.equal(await banner('planErr'), '');
    const signedAt = Date.now();
    await type('confirm', 'SEND');
    await click('prove');
    await until(`!document.getElementById('txOut').hidden || !document.getElementById('proveErr').hidden`, 'the signature');
    assert.equal(await banner('proveErr'), '');
    const details = checkTx(await text('txHex'), { tokenType: TOKEN, amount: 50n, recipientHex }, 120, signedAt);
    // The ledger orders the inputs by coin, not by value: compare without the order.
    assert.ok(details.inputs.every((i) => i.section === 'guaranteed' && i.type === TOKEN));
    assert.deepEqual(details.inputs.map((i) => i.value).sort(), [40n, 70n]);
    assert.ok(details.outputs.every((o) => o.type === TOKEN));
  });

  await step('unshielded: sending to your own address is allowed and flagged', async () => {
    await type('token', NIGHT);
    await type('to', own.unshielded.address);
    await type('amount', '5');
    await click('review');
    assert.match(await text('planWarn'), /sends to yourself/);
  });

  await step('unshielded: the recipient address can be worked out from its recovery phrase; the phrase is not kept', async () => {
    const otherPhrase = generateMnemonic(wordlist, 256);
    const other = deriveColdKeys(L, otherPhrase, 'other pass', network);
    await type('toPhrase', 'abandon abandon abandon');
    await click('toDerive');
    assert.match(await banner('toErr'), /Not a valid BIP-39/);
    assert.equal(await page(`document.getElementById('to').value`), own.unshielded.address, 'a refused phrase leaves the recipient alone');
    await type('toPhrase', otherPhrase);
    await type('toPass', 'other pass');
    await click('toDerive');
    assert.equal(await banner('toErr'), '');
    assert.equal(await page(`document.getElementById('to').value`), other.address);
    assert.equal(await page(`document.getElementById('toPhrase').value + document.getElementById('toPass').value`), '');
    assert.match(await text('toNote'), /with a passphrase/);
    await click('review');
    assert.equal(await banner('planErr'), '');
    assert.ok((await text('planKv')).includes(other.address));
    assert.match(await text('planWarn'), /worked out from a recovery phrase/);
    assert.ok(!(await page(`document.documentElement.outerHTML`)).includes(otherPhrase), 'the phrase is nowhere in the page');
    // Typing another address by hand drops the note and the warning.
    await type('to', recipient);
    assert.equal(await visible('toNote'), false);
    await click('review');
    assert.doesNotMatch(await text('planWarn'), /worked out from a recovery phrase/);
  });

  await step('the review shows this machine\'s clock on its own, large and bold', async () => {
    assert.match(await text('clock'), /\d{4}/);
    const style = await page(`(() => { const c = getComputedStyle(document.getElementById('clock')); return c.fontWeight + ' ' + parseFloat(c.fontSize); })()`);
    const [weight, size] = style.split(' ').map(Number);
    assert.ok(weight >= 700 && size >= 24, `clock style ${style}`);
    assert.match(await page(`document.querySelector('.clockbox').textContent`), /Check that this is the correct date and time/);
  });

  // ---------- the shielded flows

  await step('key files are accepted by hash only; each flow says what it still needs', async () => {
    const junk = join(mkdtempSync(join(tmpdir(), 'cold-page-')), 'output.prover');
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
    assert.match(await text('snapChecks'), /NIGHT: 83700000 STAR \(83\.700000 NIGHT\) in 3 coin\(s\)/);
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
    await type('ttl', '60');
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
    assert.equal(await text('public'), '');
    assert.equal(await text('publicQrBox'), '');
  });

  await step('Clear everything empties the fields', async () => {
    await click('clear');
    assert.equal(await page(`['phrase', 'pass', 'inText', 'to', 'toPhrase', 'toPass', 'sendTo', 'redeemTo', 'amount', 'confirm'].map((id) => document.getElementById(id).value).join('')`), '');
    assert.equal(await locked('s2'), true);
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
