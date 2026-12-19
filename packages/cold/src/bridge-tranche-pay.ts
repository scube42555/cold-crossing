// Cold: the operator signs a tranche of payouts held for later (OPTICAL-DESIGN.md G8, part 2). Offline.
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-tranche-pay.js [--count n] [--first 30] [--last 2880] [--gap 20] [--valid-min 360]
//        [--config bridge-config.json] [--input bridge-payout-input.json] [--feed cold-contract.feed.json]
//        [--bridge <folder with the bridge contract's files>] [--held bridge-held.json] [--out bridge-tranche.json]
// Takes up to --count burns waiting to be paid (all, up to 20, if not given; chosen at random when fewer), gives each
// a window opening at a random second between --first and --last minutes from the payout input's reading, at least --gap
// minutes apart, valid for a random length between --valid-min minutes and twice that (at most 24 h), each its own (the
// windows are public on Cardano: one length for all, or whole minutes apart, would group the tranche), and each its own
// lock coin and fee coin. One summary of
// every payout, one typed PAY, then every payout is signed with the cold share. The held payouts are recorded in
// bridge-held.json before the file is written: until each window closes, its burn is not paid again. The hot side
// submits each one alone when its window opens (hot:bridge-tranche-submit).
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as R from '@midnight-ntwrk/compact-runtime';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgePinsFor } from './bridgecontracts.js';
import { heldNow, readHeld, writeHeld } from './bridgeheld.js';
import { bridgeIndexOf, deriveOperatorKeys, openAsOperator, operatorCommitmentOf, sealToOperator } from './bridgeops.js';
import { type PayoutInput, buildPayout, signPayout } from './bridgepayout.js';
import { type HeldPayout, type TrancheFile, HELD_FILE, TRANCHE_MAX, addHeld, pickWindows, WINDOW_MAX_MIN } from './bridgetranche.js';
import { addressText, slotOf, timeOf } from './cardano.js';
import { toHex } from './hex.js';
import { sha256hex } from './mqr.js';
import { localStamp } from './timefmt.js';
import { importPinnedContract, readContractFeed } from './wnightcold.js';
import { unitsText } from './bridgeunit.js';
import { type BridgeNetworks, bridgeNetworksOf } from './bridgenet.js';
import { nameNote, namesFromEnv } from './recipientname.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const stop = (why: string, code = 1): never => {
  console.error(why);
  process.exit(code);
};
const whole = (name: string, fallback: string, min: number, max: number): number => {
  const v = Number(flag(name, fallback));
  if (!(Number.isInteger(v) && v >= min && v <= max)) stop(`--${name} is a whole number from ${min} to ${max}.`, 2);
  return v;
};
const countAsked = flag('count', '') ? whole('count', '', 1, TRANCHE_MAX) : undefined;
const first = whole('first', '30', 0, 43200);
const last = whole('last', '2880', 1, 43200);
const gap = whole('gap', '20', 1, 1440);
const validMin = whole('valid-min', '360', 10, WINDOW_MAX_MIN);
const heldFile = flag('held', HELD_FILE);
const out = flag('out', 'bridge-tranche.json');

const config = JSON.parse(readFileSync(flag('config', 'bridge-config.json'), 'utf8'));
const input = JSON.parse(readFileSync(flag('input', 'bridge-payout-input.json'), 'utf8')) as PayoutInput;
if (config?.kind !== 'bridge-config') stop('The config is not a bridge-config file.');
let index = 0;
let pins: ReturnType<typeof bridgePinsFor>;
let nets: BridgeNetworks;
try {
  index = bridgeIndexOf(config);
  nets = bridgeNetworksOf(config, process.env.ALLOW_MAINNET === '1');
  pins = bridgePinsFor(nets.midnight, index);
} catch (e) {
  stop(`The config: ${e instanceof Error ? e.message : String(e)}`);
}
const pinned = pins!.contracts[nets!.midnight]!;
if (config.midnight?.contractAddress !== pinned) stop(`The config is not for bridge ${index}'s pinned contract.`);
if (input.kind !== 'bridge-payout-input' || input.version !== 1 || input.contractAddress !== pinned || input.lockAddress !== config.cardano.lockAddress || input.lockScriptHex !== config.cardano.lockScriptHex || input.asset !== config.cardano.asset) {
  stop('The payout input is not for this bridge (its contract, lock address, lock script or token differ from the config).');
}
const { states, ageMinutes } = readContractFeed(flag('feed', 'cold-contract.feed.json'), nets!.midnight, new Date(), pins!);
type Burn = { amount: bigint; dest: Uint8Array };
const { ledger } = await importPinnedContract<{ ledger: (s: unknown) => { operator: Uint8Array; burns: { [Symbol.iterator](): Iterator<[Uint8Array, Burn]> } } }>(
  flag('bridge', 'bridge'),
  pins!,
);
const onChain = ledger(R.ContractState.deserialize(states.contractState.serialize()).data);

const phrase = process.env.BRIDGE_OPERATOR_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_OPERATOR_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_OPERATOR_MNEMONIC is not set or not a valid phrase.');
const op = deriveOperatorKeys(CSL, phrase!, index);
if (toHex(operatorCommitmentOf(op.mintSecret)) !== toHex(onChain.operator)) stop("This phrase is not the bridge's operator.");
if (op.coldShare.paymentKeyHashHex !== config.cardano.coldShareKeyHashHex) stop("This phrase's cold share is not the lock address's.");
let held: HeldPayout[] = [];
try {
  held = heldNow(CSL, heldFile, input, { coldKeyHashHex: op.coldShare.paymentKeyHashHex, openBurnId: (s) => openAsOperator(op.encryptionSecret, s) });
} catch (e) {
  stop(`${e instanceof Error ? e.message : String(e)} Nothing was signed.`);
}

const paid = new Set<string>();
for (const p of input.payouts) {
  try {
    paid.add(toHex(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(p.sealedHex, 'hex')))));
  } catch {
    /* not this operator's */
  }
}
const heldBurns = new Set(held.map((h) => h.burn));
const toPay = [...onChain.burns].map(([id, b]) => ({ id: toHex(id), amount: b.amount, dest: b.dest })).filter((b) => !paid.has(b.id) && !heldBurns.has(b.id));
console.log(`Network:   ${nets!.label}`);
console.log(`Contract:  bridge ${index}, ${pinned} (feed read ${ageMinutes.toFixed(0)} min ago)`);
console.log(`Burns:     ${toPay.length} waiting to be paid${held.length ? `; ${held.length} more with a payout already held (${heldFile}), left alone` : ''}`);
if (toPay.length === 0) {
  console.log('Nothing to pay.');
  process.exit(3);
}
// Which burns, and in what order: at random, so the order of the payouts does not repeat the order of the burns.
for (let i = toPay.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [toPay[i], toPay[j]] = [toPay[j]!, toPay[i]!];
}
const chosen = toPay.slice(0, Math.min(countAsked ?? TRANCHE_MAX, toPay.length));
let windows: ReturnType<typeof pickWindows> = [];
try {
  windows = pickWindows(chosen.length, first, last, gap, validMin, (n) => randomInt(n));
} catch (e) {
  stop(`${e instanceof Error ? e.message : String(e)} (--first, --last, --gap). Nothing was signed.`, 2);
}

// Each payout its own lock coin and fee coin; those of payouts held before are left alone too.
const reserved = new Set(held.flatMap((h) => h.spent));
const bookNames = namesFromEnv(); // the address book's names (BOOK_NAMES from the helper), display only
type Made = { burn: (typeof chosen)[number]; destination: string; fromSlot: number; ttlSlot: number; built: ReturnType<typeof buildPayout> };
const made: Made[] = [];
for (const [i, burn] of chosen.entries()) {
  let destination: string;
  try {
    destination = addressText(CSL, CSL.Address.from_bytes(openAsOperator(op.encryptionSecret, burn.dest)), nets!.prefix);
  } catch (e) {
    stop(`Burn ${burn.id.slice(0, 16)}…: its destination does not open (${e instanceof Error ? e.message : String(e)}). Nothing was signed.`);
  }
  const fromSlot = input.tipSlot + windows[i]!.openSec;
  const ttlSlot = fromSlot + windows[i]!.lengthSec;
  let built: ReturnType<typeof buildPayout>;
  try {
    built = buildPayout(CSL, input, {
      amount: burn.amount,
      destination: destination!,
      sealedBurnId: sealToOperator(op.encryptionPublicKey, Uint8Array.from(Buffer.from(burn.id, 'hex'))),
      validFromSlot: fromSlot,
      ttlSlot,
      reserved,
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    stop(`Payout ${i + 1} of ${chosen.length}: ${why}${/split it/.test(why) ? ` This tranche needs ${chosen.length} fee coin(s) besides the held ones: hot:bridge-fee-split --count ${chosen.length + held.length}, or a smaller --count.` : ''} Nothing was signed.`);
  }
  for (const c of built!.spent) reserved.add(c);
  made.push({ burn, destination: destination!, fromSlot, ttlSlot, built: built! });
}

const at = (slot: number) => localStamp(timeOf(nets!.cardano, slot));
const tusdm = (u: bigint) => unitsText(u, config.cardano.asset);
const longest = Math.min(2 * validMin, WINDOW_MAX_MIN);
console.log(`\nTranche:   ${made.length} payout(s) held for later, each valid ${validMin === longest ? `${validMin} min` : `${validMin} to ${longest} min (its own length)`} from its opening; the hot side submits each when it opens.`);
for (const [i, m] of made.entries()) {
  console.log(`\n  ${i + 1}. burn ${m.burn.id.slice(0, 16)}…  ${tusdm(m.burn.amount)}`);
  console.log(`     to      ${m.destination}${nameNote(bookNames.get(m.destination))}  (sealed in the burn)`);
  console.log(`     opens   ${at(m.fromSlot)}`);
  console.log(`     closes  ${at(m.ttlSlot)}  (${((m.ttlSlot - m.fromSlot) / 60).toFixed(0)} min)`);
  console.log(`     ${m.built.lines.find((l) => l.startsWith('Fee:'))}`);
}
console.log(`\n  Total:   ${tusdm(made.reduce((s, m) => s + m.burn.amount, 0n))} in ${made.length} payout(s), from ${at(made[0]!.fromSlot)} to ${at(made[made.length - 1]!.fromSlot)}`);
console.log('  Each can pay only its address and amount, and needs the hot share too. Until its window closes, its burn is');
console.log(`  not paid again (${heldFile}). One that fails (a coin spent elsewhere, a protocol change) is signed again later.`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('\nCheck every amount and address above. Type PAY to sign them all with the cold share: ');
rl.close();
if (answer.trim() !== 'PAY') stop('Cancelled. Nothing was signed.');

const tranche: TrancheFile = {
  kind: 'bridge-tranche',
  version: 1,
  payouts: made.map((m) => ({
    kind: 'bridge-payout',
    version: 1,
    burnIdHex: m.burn.id,
    destination: m.destination,
    amount: m.burn.amount.toString(),
    txHex: m.built.txHex,
    bodyHashHex: m.built.bodyHashHex,
    coldWitnessHex: signPayout(CSL, m.built.txHex, op.coldShare.paymentKey),
  })),
};
// Recorded before the file is written: a payout that leaves this machine is always in the record.
writeHeld(
  addHeld(readHeld(heldFile), made.map((m) => ({ burn: m.burn.id, txHash: m.built.bodyHashHex, amount: m.burn.amount.toString(), fromSlot: m.fromSlot, ttlSlot: m.ttlSlot, spent: m.built.spent })),
    input.tipSlot, slotOf(nets!.cardano, new Date()), new Set(input.payouts.map((p) => p.txHash))),
  heldFile,
);
const text = JSON.stringify(tranche, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Recorded ${made.length} held payout(s) in ${heldFile}.`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): ${made.length} payout(s) with the cold share's signature. Take it to the hot machine (hot:bridge-tranche-submit).`);
