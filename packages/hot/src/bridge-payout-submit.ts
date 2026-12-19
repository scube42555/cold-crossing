// Hot: add the hot share's signature to the operator's payout and submit it to Cardano preprod (BRIDGE-DESIGN.md
// phase B4, step c).
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-payout-submit.js [bridge-payout.json] [--config bridge-config.json] [--wait]
// A payout held for later (cold:bridge-payout --start-in) is refused by the chain before its window opens: without
// --wait this stops and says when; with --wait it asks for SUBMIT now and submits when the window opens.
// Checks the cold signature, shows where the payout goes, signs with the hot share (which also covers the fee wallet's
// input), and after a typed SUBMIT submits through Demeter and waits for the transaction to be on chain.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { type PayoutSigned, assemblePayout, payoutWindow, signPayout, outputTotals } from './bridgepayout.js';
import { addressText, amountText, slotOf, timeOf } from './cardano.js';
import { demeter } from './demeter.js';
import { localStamp } from './timefmt.js';
import { netsOfConfig } from './bridgenetcli.js';
import { CARDANO_NETWORKS } from './cardano.js';

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configFile = ci >= 0 ? args[ci + 1]! : 'bridge-config.json';
const file = args.find((a, i) => !a.startsWith('--') && (ci < 0 || i !== ci + 1)) ?? 'bridge-payout.json';
const wait = args.includes('--wait');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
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
const hot = deriveHotShare(CSL, phrase, bridgeIndexOf(config), nets.cardano);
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
  const a = addressText(CSL, o.address(), nets.prefix);
  const m = outputTotals(CSL, o, config.cardano.asset as string);
  const role = a === config.cardano.lockAddress ? 'Back to lock:' : a === hot.address ? 'Fee change:  ' : 'Pay to:      ';
  console.log(`  ${role} ${a}  ${amountText(m)}`);
}
console.log(`  Fee:          ${(Number(tx.body().fee().to_str()) / 1e6).toFixed(6)} ADA`);
// The window as the transaction carries it: the chain enforces this, not the file.
const win = payoutWindow(CSL, p.txHex);
const nowSlot = slotOf(nets.cardano, new Date());
if (win.fromSlot !== undefined) console.log(`  Opens:        ${localStamp(timeOf(nets.cardano, win.fromSlot))} (slot ${win.fromSlot})`);
if (win.ttlSlot !== undefined) console.log(`  Expires:      ${localStamp(timeOf(nets.cardano, win.ttlSlot))} (slot ${win.ttlSlot})`);
if (win.ttlSlot !== undefined && nowSlot >= win.ttlSlot) {
  console.error('Its window has closed: the chain would refuse it. Nothing was submitted; the operator signs a new payout (the burn still waits).');
  process.exit(1);
}
const early = win.fromSlot !== undefined && nowSlot < win.fromSlot;
if (early && !wait) {
  console.error(`Its window opens ${localStamp(timeOf(nets.cardano, win.fromSlot!))}: the chain refuses it before then. Nothing was submitted. Run this again then, or with --wait.`);
  process.exit(4);
}
const { signedHex, txHashHex } = assemblePayout(CSL, p.txHex, [p.coldWitnessHex, signPayout(CSL, p.txHex, hot.paymentKey)]);
console.log('Both shares have signed; the signatures verify.');
const d = demeter(nets.cardano);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(`Submit to ${CARDANO_NETWORKS[nets.cardano].label} through Demeter (${d.host})? Type SUBMIT: `);
rl.close();
if (answer.trim() !== 'SUBMIT') {
  console.log('Cancelled. Nothing was submitted.');
  process.exit(1);
}
if (early) {
  // A few seconds past the opening: the node checks the window against the slot of the block it builds next.
  const ms = timeOf(nets.cardano, win.fromSlot!).getTime() + 20_000 - Date.now();
  console.log(`Waiting ${Math.ceil(ms / 60_000)} min for the window to open (${localStamp(timeOf(nets.cardano, win.fromSlot!))}); keep this running.`);
  await new Promise((r) => setTimeout(r, Math.max(0, ms)));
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
