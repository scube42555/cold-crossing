// Drives dist/hot-page.html in bridge mode (hot_server.py --bridge, Midnight preview) in headless Chromium, against the
// stand-in scripts of tests-hot/fake-dist: no Demeter, no wallet, no network. Run with `npm run test:hotpage-bridge`
// after `npm run build`. Needs Chromium (CHROMIUM) and python3. The "secrets" set here are made-up markers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startBrowser } from './cdp.mjs';
import { decodeMqrText } from '../dist/mqr.js';

const CONFIG = {
  kind: 'bridge-config', version: 1,
  cardano: { network: 'preprod', asset: 'e6'.repeat(28) + '0014df10745553444d', lockAddress: 'addr_test1w' + 'p'.repeat(52),
    lockScriptHex: '8201', hotShareKeyHashHex: 'aa'.repeat(28), coldShareKeyHashHex: 'bb'.repeat(28) },
  midnight: { network: 'preview', contractAddress: 'f6'.repeat(32), tokenColorHex: 'af'.repeat(32) },
  operator: { commitmentHex: '11'.repeat(32), encryptionPublicKeyHex: '22'.repeat(32) },
  cardanoAssetIdHex: '33'.repeat(32), sizes: ['1000000', '10000000', '100000000'],
};
const FROM = 'addr_test1q' + 'z'.repeat(100);
const SHIELDED = 'mn_shield-addr_preview1' + 'q'.repeat(140);
const WITNESS = { kind: 'cardano-witness', version: 1, network: 'preprod', bodyHashHex: 'ee'.repeat(32), witnessHex: '8258' + 'ab'.repeat(100) };
const PAYOUT = { kind: 'bridge-payout', version: 1, burnIdHex: 'e6'.repeat(32), destination: FROM, amount: '1000000',
  txHex: '84a4' + '00'.repeat(60), bodyHashHex: 'af'.repeat(32), coldWitnessHex: '8258' + 'cd'.repeat(100) };
const HOT = 'hot-share-marker-not-a-phrase-77';
const DEMETER = 'demeter-marker-not-a-key-77';

const folder = mkdtempSync(join(tmpdir(), 'hot-bridge-test-'));
writeFileSync(join(folder, 'bridge-config.json'), JSON.stringify(CONFIG));
const env = { ...process.env, MIDNIGHT_NETWORK: 'preview', BRIDGE_HOT_MNEMONIC: HOT, DEMETER_CARDANO_PREPROD_URL: 'https://example.invalid', DEMETER_CARDANO_PREPROD_KEY: DEMETER };
delete env.SPONSOR_MNEMONIC;
const port = 20000 + Math.floor(Math.random() * 2000);
const server = spawn('python3', ['tools/hot_server.py', '--bridge', '--dir', folder, '--port', String(port), '--dist', resolve('tests-hot/fake-dist')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOut = '';
const openUrl = await new Promise((ok, fail) => {
  const timer = setTimeout(() => fail(new Error(`The server did not start:\n${serverOut}`)), 15_000);
  const seen = (chunk) => {
    serverOut += chunk;
    const m = /Open:\s+(http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]{32})/.exec(serverOut);
    if (m) {
      clearTimeout(timer);
      ok(m[1]);
    }
  };
  server.stdout.on('data', seen);
  server.stderr.on('data', seen);
});
assert.match(serverOut, /Network: preview {2}\(bridge: Cardano preprod and Midnight preview\)/);

const b = await startBrowser();
const { cdp, page, type, click, text, visible, until, banner, requests, problems } = b;
const disabled = (id) => page(`document.getElementById(${JSON.stringify(id)}).disabled`);
const steps = [];
const step = async (name, fn) => {
  await fn();
  steps.push(name);
  console.log(`ok - ${name}`);
};
const qrText = (box) => page(`document.querySelector('#${box} pre')?.textContent ?? ''`);
try {
  await cdp('Page.navigate', { url: openUrl });
  await until(`document.getElementById('sBridge')?.hidden === false && (document.getElementById('bridgeChecks')?.children.length ?? 0) > 0`, 'the bridge section');

  await step('bridge mode shows the bridge and steps 3 and 4, hides the plain steps, and says what is set without the values', async () => {
    for (const id of ['sGoal', 's1', 's2', 'sF', 's5']) assert.equal(await visible(id), false, id);
    for (const id of ['s3', 's4']) assert.equal(await visible(id), true, id);
    assert.equal(await page(`document.getElementById('s3').classList.contains('locked')`), false);
    const checks = await text('bridgeChecks');
    assert.ok(checks.includes(CONFIG.cardano.lockAddress));
    assert.ok(checks.includes(CONFIG.midnight.contractAddress));
    assert.match(checks, /sizes 1, 10, 100 tUSDM/);
    assert.match(checks, /DEMETER_CARDANO_PREPROD_URL and _KEY are set/);
    assert.match(checks, /BRIDGE_HOT_MNEMONIC is set/);
  });

  await step('the relay runs with fixed arguments; its files are listed with QR codes of their kinds', async () => {
    await click('relayBtn');
    await until(`document.getElementById('relayFiles').textContent.includes('bridge-payout-input.json')`, 'the relay files');
    assert.match(await text('relayLog'), /ARGS \["--config","bridge-config.json"\]/);
    assert.match(await text('relayLog'), /Hot share in the environment: yes/);
    assert.match(await text('relayFiles'), /bridge-pending\.json: .*QR kind bpending/);
    await page(`[...document.querySelectorAll('#relayActions button')].find((x) => x.textContent.includes('bridge-pending.json')).click()`);
    await until(`!!document.querySelector('#relayQrBox pre')`, 'the QR codes');
    assert.equal(decodeMqrText(await qrText('relayQrBox')).kind, 'bpending');
  });

  await step('a lock is refused with a bad address, built with good fields, and shown as QR (kind cunsigned)', async () => {
    await type('lockFrom', 'addr1mainnet');
    await type('lockTo', SHIELDED);
    await click('lockBtn');
    await until(`!document.getElementById('bridgeErr').hidden`, 'the refusal');
    assert.match(await banner('bridgeErr'), /not a Cardano preprod address/);
    await type('lockFrom', FROM);
    await page(`document.getElementById('lockSize').value = '10'`);
    await click('lockBtn');
    await until(`!document.getElementById('lockQr').hidden`, 'the unsigned lock');
    assert.ok((await text('bridgeLog')).includes(`"--from","${FROM}","--size","10","--to-shielded","${SHIELDED}"`));
    await click('lockQr');
    await until(`!!document.querySelector('#lockQrBox pre')`, 'the lock QR codes');
    assert.equal(decodeMqrText(await qrText('lockQrBox')).kind, 'cunsigned');
    assert.equal(await disabled('lockSubmit'), true, 'no witness yet');
  });

  await step('the witness is received; the lock is submitted after a typed SUBMIT', async () => {
    await page(`document.getElementById('witDetails').open = true`);
    await type('witText', JSON.stringify(WITNESS));
    await click('witUse');
    await until(`document.getElementById('lockSubmit').disabled === false`, 'the submit button');
    await click('lockSubmit');
    await until(`!document.getElementById('bridgePrompt').hidden`, 'the SUBMIT question');
    assert.match(await text('bridgePromptText'), /cardano-submit is waiting/);
    await type('bridgeConfirm', 'submit');
    await click('bridgeConfirmBtn');
    await until(`!document.getElementById('bridgeErr').hidden`, 'the refusal of a wrong word');
    await type('bridgeConfirm', 'SUBMIT');
    await click('bridgeConfirmBtn');
    await until(`!document.getElementById('bridgeDone').hidden && document.getElementById('bridgeDone').textContent.includes('Lock submitted')`, 'the submission');
    assert.ok(existsSync(join(folder, 'fake-cardano-submitted')));
    rmSync(join(folder, 'fake-cardano-submitted'));
  });

  await step('a payout is received, co-signed on request, and Cancel at the question submits nothing', async () => {
    assert.equal(await disabled('payoutBtn'), true);
    await page(`document.getElementById('payDetails').open = true`);
    await type('payText', JSON.stringify({ ...PAYOUT, destination: 'addr1mainnet' }));
    await click('payUse');
    await until(`!document.getElementById('payErr').hidden`, 'the refusal of a bad payout');
    await type('payText', JSON.stringify(PAYOUT));
    await click('payUse');
    await until(`document.getElementById('payoutBtn').disabled === false`, 'the payout button');
    await click('payoutBtn');
    await until(`!document.getElementById('bridgePrompt').hidden`, 'the SUBMIT question');
    assert.match(await text('bridgePromptText'), /bridge-payout-submit is waiting/);
    await click('bridgeCancel');
    await until(`!document.getElementById('bridgeErr').hidden && document.getElementById('bridgeErr').textContent.includes('Cancelled')`, 'the cancellation');
    assert.equal(existsSync(join(folder, 'fake-cardano-submitted')), false);
  });

  await step('through all of it: requests only to this server, no script error, no secret on the page', async () => {
    const origin = new URL(openUrl).origin;
    assert.deepEqual(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')), []);
    // The browser logs each refused request as a failed resource: exactly the three refusals this test asked for
    // (the bad lock address, the wrong confirmation word, the bad payout file), and nothing else.
    assert.equal(problems.filter((p) => /status of 400/.test(p)).length, 3);
    assert.deepEqual(problems.filter((p) => !/status of 400/.test(p)), []);
    const all = await page('document.documentElement.outerHTML');
    for (const secret of [HOT, DEMETER]) assert.ok(!all.includes(secret), 'a secret on the page');
  });
  console.log(`\n${steps.length} steps passed.`);
} catch (e) {
  console.error(`\nFAILED after ${steps.length} step(s): ${e.stack ?? e}`);
  process.exitCode = 1;
} finally {
  b.close();
  server.kill();
  rmSync(folder, { recursive: true, force: true });
}
