// Hot: submit a tranche of held payouts, each when its window opens (OPTICAL-DESIGN.md G8). Nobody types after the start.
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-tranche-submit.js [bridge-tranche.json] [--config bridge-config.json] [--yes | --check]
// --check: show and check everything, submit nothing (the optical helper runs it before starting the real run).
// Shows every payout as its transaction says it (not as the file says), checks the cold signatures, asks for SUBMIT
// once (--yes: the cold side's PAY was the consent, for the optical helper), then waits: at each opening it adds the
// hot share's signature, submits through Demeter and waits for the block. Keep it running (tmux, screen); stopped and
// started again it skips what is on chain already. A window missed (the machine asleep, a coin spent elsewhere, a
// protocol change) fails harmlessly: its burn waits, and the operator signs it again once that window has closed.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { assemblePayout, payoutWindow, signPayout, outputTotals } from './bridgepayout.js';
import { parseTranche } from './bridgetranche.js';
import { addressText, amountText, slotOf, timeOf } from './cardano.js';
import { demeter } from './demeter.js';
import { localStamp } from './timefmt.js';
import { netsOfConfig } from './bridgenetcli.js';
import { CARDANO_NETWORKS } from './cardano.js';

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configFile = ci >= 0 ? args[ci + 1]! : 'bridge-config.json';
const file = args.find((a, i) => !a.startsWith('--') && (ci < 0 || i !== ci + 1)) ?? 'bridge-tranche.json';
const stop = (why: string, code = 1): never => {
  console.error(why);
  process.exit(code);
};
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
let tranche: ReturnType<typeof parseTranche>;
try {
  tranche = parseTranche(readFileSync(file, 'utf8'));
} catch (e) {
  stop(`${file}: ${e instanceof Error ? e.message : String(e)}. Nothing was submitted.`, 2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase.', 2);
const hot = deriveHotShare(CSL, phrase!, bridgeIndexOf(config), nets.cardano);
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) stop(`This phrase is not the bridge's hot share (its key hash is not the one in ${configFile}).`);

const asset = config.cardano.asset as string;
const at = (slot: number) => localStamp(timeOf(nets.cardano, slot));
// Every payout signed by both shares now (a bad cold signature stops everything before anything is submitted).
const items = tranche!.payouts.map((p, i) => {
  const tx = CSL.Transaction.from_hex(p.txHex);
  const win = payoutWindow(CSL, p.txHex);
  if (win.fromSlot === undefined || win.ttlSlot === undefined) stop(`Payout ${i + 1} has no window: not a held payout. Nothing was submitted.`);
  let signed: ReturnType<typeof assemblePayout>;
  try {
    signed = assemblePayout(CSL, p.txHex, [p.coldWitnessHex, signPayout(CSL, p.txHex, hot.paymentKey)]);
  } catch (e) {
    stop(`Payout ${i + 1}: ${e instanceof Error ? e.message : String(e)} Nothing was submitted.`);
  }
  const lines: string[] = [];
  const outs = tx.body().outputs();
  for (let j = 0; j < outs.len(); j++) {
    const o = outs.get(j);
    const a = addressText(CSL, o.address(), nets.prefix);
    const m = outputTotals(CSL, o, asset);
    const role = a === config.cardano.lockAddress ? 'back to lock' : a === hot.address ? 'fee change  ' : 'pay to      ';
    lines.push(`     ${role} ${a}  ${amountText(m)}`);
  }
  return { n: i + 1, burn: p.burnIdHex, fromSlot: win.fromSlot!, ttlSlot: win.ttlSlot!, signed: signed!, lines, fee: Number(tx.body().fee().to_str()) / 1e6 };
}).sort((a, b) => a.fromSlot - b.fromSlot);

console.log(`Network:  ${CARDANO_NETWORKS[nets.cardano].label}`);
console.log(`Tranche:  ${file}, ${items.length} payout(s) held for later; both shares' signatures verify.`);
for (const it of items) {
  console.log(`\n  ${it.n}. burn ${it.burn.slice(0, 16)}…, transaction ${it.signed.txHashHex}`);
  for (const l of it.lines) console.log(l);
  console.log(`     fee          ${it.fee.toFixed(6)} ADA`);
  console.log(`     window       ${at(it.fromSlot)} to ${at(it.ttlSlot)}`);
}
if (args.includes('--check')) {
  // A window already closed is no reason to refuse the rest: the run reports it as missed.
  console.log('\nChecked; nothing was submitted (--check).');
  process.exit(0);
}
const d = demeter(nets.cardano);
if (!args.includes('--yes')) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\nSubmit each to ${CARDANO_NETWORKS[nets.cardano].label} through Demeter (${d.host}) when its window opens? Type SUBMIT: `);
  rl.close();
  if (answer.trim() !== 'SUBMIT') stop('Cancelled. Nothing was submitted.');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const onChain = (id: string) => d.get<{ block_height: number; block_time: number } | null>(`/txs/${id}`, { notFound: null });
const result = { paid: 0, already: 0, missed: 0, failed: 0 };
for (const it of items) {
  const label = `Payout ${it.n} (burn ${it.burn.slice(0, 16)}…)`;
  const seen = await onChain(it.signed.txHashHex);
  if (seen) {
    console.log(`${label}: on chain already, block ${seen.block_height}.`);
    result.already++;
    continue;
  }
  if (slotOf(nets.cardano, new Date()) >= it.ttlSlot) {
    console.log(`${label}: its window closed ${at(it.ttlSlot)} before it was submitted. Its burn waits; the operator signs it again (a later tranche or settle).`);
    result.missed++;
    continue;
  }
  // A little after the opening: the node checks the window against the slot of the block it builds next.
  const ms = timeOf(nets.cardano, it.fromSlot).getTime() + 20_000 - Date.now();
  if (ms > 0) {
    console.log(`${label}: waiting for its window, ${at(it.fromSlot)} (in ${Math.ceil(ms / 60_000)} min).`);
    // In steps, so a machine that slept wakes to the right time rather than a timer's idea of it.
    while (Date.now() < timeOf(nets.cardano, it.fromSlot).getTime() + 20_000) await sleep(Math.min(60_000, timeOf(nets.cardano, it.fromSlot).getTime() + 20_000 - Date.now()));
    if (slotOf(nets.cardano, new Date()) >= it.ttlSlot) {
      console.log(`${label}: its window closed while this machine was away. Its burn waits; the operator signs it again.`);
      result.missed++;
      continue;
    }
  }
  try {
    const id = await d.submit(Buffer.from(it.signed.signedHex, 'hex'));
    console.log(`${label}: submitted ${id} (${id === it.signed.txHashHex ? 'as built' : 'WARNING: not the hash built'}), ${localStamp(new Date())}.`);
  } catch (e) {
    // A coin spent elsewhere or a protocol change: harmless, the burn waits for another payout.
    console.log(`${label}: refused (${e instanceof Error ? e.message.slice(0, 300) : String(e)}). Its burn waits; the operator signs it again once its window has closed.`);
    result.failed++;
    continue;
  }
  let landed = false;
  for (let i = 0; i < 60 && !landed; i++) {
    await sleep(10_000);
    const s = await onChain(it.signed.txHashHex);
    if (s) {
      console.log(`${label}: on chain, block ${s.block_height}, ${localStamp(new Date(s.block_time * 1000))}.`);
      landed = true;
    }
  }
  if (landed) result.paid++;
  else {
    console.log(`${label}: not seen on chain within 10 minutes; it may still land before ${at(it.ttlSlot)}.`);
    result.failed++;
  }
}
console.log(`\nTranche done: ${result.paid} paid now, ${result.already} paid before, ${result.missed} missed, ${result.failed} failed. Next: settle (it marks the paid burns).`);
process.stdout.write('\x07');
process.exit(result.missed + result.failed ? 5 : 0);
