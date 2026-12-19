// Cold: the operator builds and signs a payout for a burn (BRIDGE-DESIGN.md phase B4, step c). Offline.
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-payout.js [--config bridge-config.json] [--input bridge-payout-input.json] [--feed cold-contract.feed.json]
//                              [--bridge <folder with the bridge contract's files>] [--valid-min 120] [--out bridge-payout.json]
//                              [--burn <burn id>] [--start-in <minutes>] [--held bridge-held.json]
// --held: burns with a payout held for later (bridge-tranche-pay) are not paid again, and their coins are left alone.
// --start-in: a payout held for later (OPTICAL-DESIGN.md G8): the chain refuses it until that many minutes after the
// payout input was read on the hot side; it stays valid --valid-min minutes from then. It takes one fee coin only.
// --burn: this burn instead of the first (optical_cold.py settle takes them in random order); refused unless it is
// waiting in the contract and not paid on Cardano yet.
// Reads the burns waiting in the contract (from the contract feed, checked against the pins), leaves out any already paid
// on Cardano (a payout's sealed burn id, opened here), opens the first one's destination, shows the payout and, after a
// typed PAY, signs it with the cold share. Writes bridge-payout.json: the transaction and the cold signature. The hot side
// adds the hot share's signature and submits (hot:bridge-payout-submit); then markPaid (cold:bridge-mark-paid).
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as R from '@midnight-ntwrk/compact-runtime';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgePinsFor } from './bridgecontracts.js';
import { bridgeIndexOf, deriveOperatorKeys, openAsOperator, operatorCommitmentOf, sealToOperator } from './bridgeops.js';
import { type PayoutInput, type PayoutSigned, buildPayout, signPayout } from './bridgepayout.js';
import { heldNow, readHeld, writeHeld } from './bridgeheld.js';
import { BURN_ID } from './bridgesettle.js';
import { HELD_FILE, addHeld } from './bridgetranche.js';
import { addressText, slotOf } from './cardano.js';
import { toHex } from './hex.js';
import { sha256hex } from './mqr.js';
import { importPinnedContract, readContractFeed } from './wnightcold.js';
import { unitsText } from './bridgeunit.js';
import { type BridgeNetworks, bridgeNetworksOf } from './bridgenet.js';
import { nameNote, namesFromEnv } from './recipientname.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
const config = JSON.parse(readFileSync(flag('config', 'bridge-config.json'), 'utf8'));
const input = JSON.parse(readFileSync(flag('input', 'bridge-payout-input.json'), 'utf8')) as PayoutInput;
const validMin = Number(flag('valid-min', '120'));
const startIn = Number(flag('start-in', '0'));
const out = flag('out', 'bridge-payout.json');
const picked = flag('burn', '');
if (picked && !BURN_ID.test(picked)) stop('--burn is a burn id: 64 lowercase hex characters.');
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
if (!(validMin >= 10 && validMin <= 1440)) stop('--valid-min is from 10 to 1440 minutes.');
// 30 days at most: a protocol change before the window opens would make the payout fail (harmlessly), and the longer
// it waits, the likelier its reserved coins are spent some other way.
if (!(Number.isInteger(startIn) && startIn >= 0 && startIn <= 43200)) stop('--start-in is whole minutes from 0 to 43200 (30 days).');
const { states, ageMinutes } = readContractFeed(flag('feed', 'cold-contract.feed.json'), nets!.midnight, new Date(), pins!);
// The contract's state, read with its own compiled code (accepted by hash; nothing is proved here).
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

const paidOnCardano = new Map<string, string>();
for (const p of input.payouts) {
  try {
    paidOnCardano.set(toHex(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(p.sealedHex, 'hex')))), p.txHash);
  } catch {
    console.warn(`  payout ${p.txHash.slice(0, 16)}…: its burn id does not open with this operator key; ignored.`);
  }
}
let held: ReturnType<typeof heldNow> = [];
try {
  held = heldNow(CSL, flag('held', HELD_FILE), input, { coldKeyHashHex: op.coldShare.paymentKeyHashHex, openBurnId: (s) => openAsOperator(op.encryptionSecret, s) });
} catch (e) {
  stop(`${e instanceof Error ? e.message : String(e)} Nothing was signed.`);
}
const heldBurns = new Set(held.map((h) => h.burn));
const reservedCoins = new Set(held.flatMap((h) => h.spent));
const waiting = [...onChain.burns].map(([id, b]) => ({ id: toHex(id), amount: b.amount, dest: b.dest }));
const awaitingMark = waiting.filter((b) => paidOnCardano.has(b.id));
const toPay = waiting.filter((b) => !paidOnCardano.has(b.id) && !heldBurns.has(b.id));
for (const b of waiting.filter((x) => heldBurns.has(x.id) && !paidOnCardano.has(x.id))) {
  console.log(`  burn ${b.id.slice(0, 16)}…: a payout is held for later (${HELD_FILE}); not paid again`);
}
console.log(`Contract:  bridge ${index}, ${pinned} (feed read ${ageMinutes.toFixed(0)} min ago): ${waiting.length} burn(s) waiting`);
for (const b of awaitingMark) console.log(`  burn ${b.id.slice(0, 16)}…: paid on Cardano in ${paidOnCardano.get(b.id)!.slice(0, 16)}…, not marked yet: run cold:bridge-mark-paid`);
const burn = picked ? toPay.find((b) => b.id === picked) : toPay[0];
if (picked && !burn) {
  console.error(`Burn ${picked.slice(0, 16)}… is not waiting to be paid: not in the contract, paid on Cardano already, or with a payout held for later. Nothing was signed.`);
  process.exit(3);
}
if (!burn) {
  console.log('Nothing to pay.');
  process.exit(0);
}
let destination: string;
try {
  destination = addressText(CSL, CSL.Address.from_bytes(openAsOperator(op.encryptionSecret, burn.dest)), nets!.prefix);
} catch (e) {
  stop(`Burn ${burn.id.slice(0, 16)}…: its destination does not open (${e instanceof Error ? e.message : String(e)}). Not paying it.`);
}
const validFromSlot = startIn > 0 ? input.tipSlot + startIn * 60 : undefined;
const ttlSlot = (validFromSlot ?? input.tipSlot) + validMin * 60;
const built = buildPayout(CSL, input, {
  amount: burn.amount,
  destination: destination!,
  sealedBurnId: sealToOperator(op.encryptionPublicKey, Uint8Array.from(Buffer.from(burn.id, 'hex'))),
  ttlSlot,
  ...(validFromSlot !== undefined ? { validFromSlot } : {}),
  // With payouts held, or this one held: one fee coin, none of theirs.
  ...(validFromSlot !== undefined || reservedCoins.size ? { reserved: reservedCoins } : {}),
});
console.log(`Burn:      ${burn.id}  (${burn.amount} units, ${unitsText(burn.amount, config.cardano.asset)}); ${toPay.length} burn(s) to pay, ${picked ? 'this is the one asked for (--burn)' : 'this is the first'}`);
// The destination's name in the address book, if the helper passed the book's names (BOOK_NAMES).
const bookNames = namesFromEnv();
for (const l of built.lines) console.log(l.includes(destination!) ? `${l}${nameNote(bookNames.get(destination!))}` : l);
console.log(`           (the address sealed in the burn: check it is the one the burn was meant for)`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount and the address above. Type PAY to sign with the cold share: ');
rl.close();
if (answer.trim() !== 'PAY') {
  console.log('Cancelled. Nothing was signed.');
  process.exit(1);
}
const signed: PayoutSigned = {
  kind: 'bridge-payout',
  version: 1,
  burnIdHex: burn.id,
  destination: destination!,
  amount: burn.amount.toString(),
  txHex: built.txHex,
  bodyHashHex: built.bodyHashHex,
  coldWitnessHex: signPayout(CSL, built.txHex, op.coldShare.paymentKey),
};
// A held payout is recorded before it leaves this machine: until its window closes, this burn is not paid again.
if (validFromSlot !== undefined) {
  const heldFile = flag('held', HELD_FILE);
  writeHeld(addHeld(readHeld(heldFile), [{ burn: burn.id, txHash: built.bodyHashHex, amount: burn.amount.toString(), fromSlot: validFromSlot, ttlSlot, spent: built.spent }],
    input.tipSlot, slotOf(nets!.cardano, new Date()), new Set(input.payouts.map((p) => p.txHash))), heldFile);
  console.log(`Recorded in ${heldFile}: until its window closes, burn ${burn.id.slice(0, 16)}… is not paid again.`);
}
const text = JSON.stringify(signed, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): the payout and the cold share's signature. Take it to the hot machine (hot:bridge-payout-submit).`);
