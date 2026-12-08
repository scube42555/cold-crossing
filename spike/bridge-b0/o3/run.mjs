// Runs the page offline in headless Chromium (file://, network emulated offline, CSP allowing nothing), signs the hot
// side's unsigned transaction there, and checks the witness in Node.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { startBrowser } from '../../../scripts/cdp.mjs';
import { summarize } from './shared.mjs';

const here = import.meta.dirname;
const u = JSON.parse(readFileSync(join(here, 'work', 'unsigned.json'), 'utf8'));
const pageUrl = pathToFileURL(join(here, 'work', 'o3-page.html')).href;
const b = await startBrowser();
try {
  await b.cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  const t0 = Date.now();
  await b.cdp('Page.navigate', { url: pageUrl });
  await b.until(`document.getElementById('status')?.textContent === 'ready'`, 'the page to start', 60_000);
  console.log(`ok - page started offline in ${Date.now() - t0} ms`);
  const r = await b.page(`window.__sign(${JSON.stringify(u.phrase)}, ${JSON.stringify(u.txHex)})`);
  assert.equal(r.address, u.payer);
  console.log('ok - the page derives the same address as Node');
  console.log(r.lines.map((l) => `   ${l}`).join('\n'));
  assert.deepEqual(r.lines, summarize(CSL, u.txHex).lines);
  console.log('ok - the page shows what Node decodes');

  const w = CSL.Vkeywitness.from_hex(r.witnessHex);
  const hash = CSL.FixedTransaction.from_hex(u.txHex).transaction_hash();
  assert.equal(r.bodyHashHex, hash.to_hex());
  assert.ok(w.vkey().public_key().verify(hash.to_bytes(), w.signature()));
  assert.equal(w.vkey().public_key().hash().to_hex(), u.paymentHashHex);
  console.log('ok - the witness verifies against the body hash, made by the key that owns the input address');
  const fixed = CSL.FixedTransaction.from_hex(u.txHex);
  fixed.add_vkey_witness(w);
  console.log(`ok - signed transaction assembled: ${fixed.to_bytes().length} bytes`);
  const other = b.requests.filter((x) => x !== pageUrl);
  assert.deepEqual(other, []);
  assert.deepEqual(b.problems, []);
  console.log('ok - no request besides the page itself, no script error');
} finally {
  b.close();
}
