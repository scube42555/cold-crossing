// Hot: add the hot share's signature to the operator's payout and submit it to Cardano preprod (BRIDGE-DESIGN.md
// phase B4, step c).
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-payout-submit.js [bridge-payout.json] [--config bridge-config.json]
// Checks the cold signature, shows where the payout goes, signs with the hot share (which also covers the fee wallet's
// input), and after a typed SUBMIT submits through Demeter and waits for the transaction to be on chain.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { type PayoutSigned, assemblePayout, signPayout } from './bridgepayout.js';
import { amountText } from './cardano.js';
import { demeter } from './demeter.js';
import { localStamp } from './timefmt.js';

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configFile = ci >= 0 ? args[ci + 1]! : 'bridge-config.json';
const file = args.find((a, i) => !a.startsWith('--') && (ci < 0 || i !== ci + 1)) ?? 'bridge-payout.json';
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const p = JSON.parse(readFileSync(file, 'utf8')) as PayoutSigned;
if (p.kind !== 'bridge-payout' || p.version !== 1) {
  console.error(`${file} is not a bridge-payout file from cold:bridge-payout.`);
  process.exit(2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase.');
  process.exit(2);
}
const hot = deriveHotShare(CSL, phrase, bridgeIndexOf(config));
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) {
  console.error(`This phrase is not the bridge's hot share (its key hash is not the one in ${configFile}).`);
  process.exit(1);
}
// Show what the transaction itself does, not what the file says it does.
const tx = CSL.Transaction.from_hex(p.txHex);
const outs = tx.body().outputs();
console.log(`Payout for burn ${p.burnIdHex.slice(0, 16)}… (${p.amount} units), transaction ${p.bodyHashHex}:`);
for (let i = 0; i < outs.len(); i++) {
  const o = outs.get(i);
  const a = o.address().to_bech32('addr_test');
  const m = new Map<string, bigint>([['lovelace', BigInt(o.amount().coin().to_str())]]);
  const asset = config.cardano.asset as string;
  const q = o.amount().multiasset()?.get_asset(CSL.ScriptHash.from_hex(asset.slice(0, 56)), CSL.AssetName.new(Buffer.from(asset.slice(56), 'hex')));
  if (q && q.to_str() !== '0') m.set(asset, BigInt(q.to_str()));
  const role = a === config.cardano.lockAddress ? 'Back to lock:' : a === hot.address ? 'Fee change:  ' : 'Pay to:      ';
  console.log(`  ${role} ${a}  ${amountText(m)}`);
}
console.log(`  Fee:          ${(Number(tx.body().fee().to_str()) / 1e6).toFixed(6)} ADA`);
const { signedHex, txHashHex } = assemblePayout(CSL, p.txHex, [p.coldWitnessHex, signPayout(CSL, p.txHex, hot.paymentKey)]);
console.log('Both shares have signed; the signatures verify.');
const d = demeter();
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(`Submit to Cardano preprod through Demeter (${d.host})? Type SUBMIT: `);
rl.close();
if (answer.trim() !== 'SUBMIT') {
  console.log('Cancelled. Nothing was submitted.');
  process.exit(1);
}
const id = await d.submit(Buffer.from(signedHex, 'hex'));
console.log(`Submitted ${id} (${id === txHashHex ? 'as built' : 'WARNING: not the hash built'}).`);
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 10_000));
  const seen = await d.get<{ block_height: number; slot: number; block_time: number } | null>(`/txs/${id}`, { notFound: null });
  if (seen) {
    console.log(`On chain: block ${seen.block_height}, slot ${seen.slot}, ${localStamp(new Date(seen.block_time * 1000))}. Next: cold:bridge-mark-paid.`);
    process.exit(0);
  }
}
console.log('Not seen on chain within 10 minutes. It may still land before it expires.');
