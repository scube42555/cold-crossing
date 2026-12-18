// Cold: the operator's round, planned (OPTICAL-DESIGN.md G7 `settle`). Offline; reads only, signs nothing, asks nothing.
// From the relay's scan, the payout input and the contract feed, with the operator's keys: the locks not minted yet,
// the burns not paid on Cardano yet, the burns paid but not marked yet, the locks still too young to mint (counted only
// if the payout input's lock coins hold them), and the books (core/bridgesettle.ts). Writes
// bridge-settle-plan.json for the cold helper, which runs bridge-mint, bridge-payout and bridge-mark-paid one act at a
// time, each with its own word.
//   MIDNIGHT_NETWORK=preview
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-plan.js [--config bridge-config.json] [--pending bridge-pending.json] [--input bridge-payout-input.json]
//                            [--feed cold-contract.feed.json] [--bridge <folder with the bridge contract's files>]
//                            [--out bridge-settle-plan.json] [--held bridge-held.json]
// --held: the payouts held for later (G8, bridge-tranche-pay); their burns are counted, not paid again.
// Exit 0: planned, the books balance. Exit 4: planned, the books do not balance (the plan is written; the round must
// not start). Exit 1: an input is not for this bridge, or the phrase is not its operator's.
import { readFileSync, writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as R from '@midnight-ntwrk/compact-runtime';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgePinsFor } from './bridgecontracts.js';
import { type BridgePending, bridgeIndexOf, deriveOperatorKeys, lockKey, openAsOperator, operatorCommitmentOf } from './bridgeops.js';
import type { PayoutInput } from './bridgepayout.js';
import { heldNow } from './bridgeheld.js';
import { booksLines, checkYoung, heldOnCardano, lockId, makePlan } from './bridgesettle.js';
import { HELD_FILE } from './bridgetranche.js';
import { timeOf } from './cardano.js';
import { localStamp } from './timefmt.js';
import { NETWORK } from './config.js';
import { toHex } from './hex.js';
import { importPinnedContract, readContractFeed } from './wnightcold.js';
import { unitName, unitsText } from './bridgeunit.js';
import { type BridgeNetworks, bridgeNetworksHere } from './bridgenet.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
// The bridged unit's name (ADA or the token's), from the config read below; used only after it is read.
const tusdm = (q: bigint): string => unitsText(q, config.cardano.asset);

// ---- Untrusted inputs first, before the phrase is read. ----
const config = JSON.parse(readFileSync(flag('config', 'bridge-config.json'), 'utf8'));
if (config?.kind !== 'bridge-config') stop('The config is not a bridge-config file.');
let index = 0;
let pins: ReturnType<typeof bridgePinsFor>;
let nets: BridgeNetworks;
try {
  index = bridgeIndexOf(config);
  nets = bridgeNetworksHere(config, NETWORK, process.env.ALLOW_MAINNET === '1');
  pins = bridgePinsFor(nets.midnight, index);
} catch (e) {
  stop(`The config: ${e instanceof Error ? e.message : String(e)}`);
}
const pinned = pins!.contracts[nets!.midnight]!;
if (config.midnight?.contractAddress !== pinned) stop(`The config is not for bridge ${index}'s pinned contract.`);
const pending = JSON.parse(readFileSync(flag('pending', 'bridge-pending.json'), 'utf8')) as BridgePending;
if (pending.kind !== 'bridge-pending' || pending.version !== 1 || pending.contractAddress !== pinned || pending.lockAddress !== config.cardano.lockAddress) {
  stop('The scan is not a bridge-scan file for this bridge.');
}
const input = JSON.parse(readFileSync(flag('input', 'bridge-payout-input.json'), 'utf8')) as PayoutInput;
if (input.kind !== 'bridge-payout-input' || input.version !== 1 || input.contractAddress !== pinned || input.lockAddress !== config.cardano.lockAddress || input.asset !== config.cardano.asset) {
  stop('The payout input is not for this bridge (its contract, lock address or token differ from the config).');
}
const { states, ageMinutes } = readContractFeed(flag('feed', 'cold-contract.feed.json'), nets!.midnight, new Date(), pins!);
// Young locks: counted only if the lock coins hold them (a wrong list from the hot side could hide a real difference).
const sizes: unknown = config.sizes;
if (!Array.isArray(sizes) || !sizes.every((x) => typeof x === 'string')) stop('The config has no list of sizes.');
let young: ReturnType<typeof checkYoung> = [];
try {
  young = checkYoung(pending.young ?? [], input.lockUtxos, config.cardano.asset, sizes as string[], pending.locks, pending.depth);
} catch (e) {
  stop(`${e instanceof Error ? e.message : String(e)} Nothing is planned: take a fresh scan and payout input.`);
}
type Burn = { amount: bigint; dest: Uint8Array };
const { ledger } = await importPinnedContract<{
  ledger: (s: unknown) => { operator: Uint8Array; minted: { member(k: Uint8Array): boolean }; burns: { [Symbol.iterator](): Iterator<[Uint8Array, Burn]> }; totalMinted: bigint; mints: bigint };
}>(flag('bridge', 'bridge'), pins!);
const onChain = ledger(R.ContractState.deserialize(states.contractState.serialize()).data);

// ---- The operator's phrase: its keys tell minted locks and paid burns apart. ----
const phrase = process.env.BRIDGE_OPERATOR_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_OPERATOR_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_OPERATOR_MNEMONIC is not set or not a valid phrase.');
const op = deriveOperatorKeys(CSL, phrase!, index);
if (toHex(operatorCommitmentOf(op.mintSecret)) !== toHex(onChain.operator)) stop("This phrase is not the bridge's operator: its commitment is not the contract's.");

const notMinted = pending.locks.filter((l) => !onChain.minted.member(lockKey(op.lockSalt, l.txHash, l.index)));
const paidOnCardano = new Map<string, string>();
for (const p of input.payouts) {
  try {
    paidOnCardano.set(toHex(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(p.sealedHex, 'hex')))), p.txHash);
  } catch {
    /* not this operator's */
  }
}
const waiting = [...onChain.burns].map(([id, b]) => ({ id: toHex(id), amount: b.amount }));
// Burns with a payout held for later: in the books, not paid again while that payout could still land.
let heldList: ReturnType<typeof heldNow> = [];
try {
  heldList = heldNow(CSL, flag('held', HELD_FILE), input, { coldKeyHashHex: op.coldShare.paymentKeyHashHex, openBurnId: (s) => openAsOperator(op.encryptionSecret, s) });
} catch (e) {
  stop(`${e instanceof Error ? e.message : String(e)} Nothing is planned.`);
}
const heldByBurn = new Map(heldList.map((h) => [h.burn, h]));
const heldWaiting = waiting.filter((b) => !paidOnCardano.has(b.id) && heldByBurn.has(b.id));
const toPay = waiting.filter((b) => !paidOnCardano.has(b.id) && !heldByBurn.has(b.id));
const toMark = waiting.filter((b) => paidOnCardano.has(b.id));

const plan = makePlan(
  notMinted.map((l) => ({ lock: lockId(l), amount: BigInt(l.quantity) })),
  toPay.map((b) => ({ burn: b.id, amount: b.amount })),
  toMark.map((b) => ({ burn: b.id, paidIn: paidOnCardano.get(b.id)! })),
  heldOnCardano(input.lockUtxos, config.cardano.asset),
  onChain.totalMinted,
  young,
  heldWaiting.map((b) => ({ burn: b.id, amount: b.amount, fromSlot: heldByBurn.get(b.id)!.fromSlot, ttlSlot: heldByBurn.get(b.id)!.ttlSlot })),
);
const out = flag('out', 'bridge-settle-plan.json');
writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');

console.log(`Network:   ${nets!.label}`);
console.log(`Contract:  bridge ${index}, ${pinned} (feed read ${ageMinutes.toFixed(0)} min ago; ${onChain.mints} mint(s) so far, ${tusdm(onChain.totalMinted)} outstanding)`);
console.log(`Scan:      ${pending.locks.length} lock(s) at least the scan's depth, ${pending.rejected.length} rejected; scanned ${pending.scannedAt}`);
for (const r of pending.rejected) console.log(`  REJECTED lock ${r.txHash.slice(0, 16)}…#${r.index}: ${r.reason}`);
console.log(`To mint:   ${notMinted.length} lock(s)${notMinted.map((l) => `\n  lock ${l.txHash.slice(0, 16)}…#${l.index}  ${tusdm(BigInt(l.quantity))}`).join('')}`);
console.log(`To pay:    ${toPay.length} burn(s)${toPay.map((b) => `\n  burn ${b.id.slice(0, 16)}…  ${tusdm(b.amount)}`).join('')}`);
if (young.length) {
  console.log(`Young:     ${young.length} lock(s) fewer than ${pending.depth} blocks deep: in the books, minted by a later round${young.map((y) => `\n  lock ${y.lock.slice(0, 16)}…#${y.lock.split('#')[1]}  ${tusdm(y.amount)}  ${y.depth} of ${pending.depth} blocks`).join('')}`);
}
if (heldWaiting.length) {
  const at = (s: number) => localStamp(timeOf(nets!.cardano, s));
  console.log(`Held:      ${heldWaiting.length} burn(s) with a payout held for later (tranche): in the books, not paid again${heldWaiting.map((b) => `\n  burn ${b.id.slice(0, 16)}…  ${tusdm(b.amount)}  opens ${at(heldByBurn.get(b.id)!.fromSlot)}, closes ${at(heldByBurn.get(b.id)!.ttlSlot)}`).join('')}`);
}
console.log(`To mark:   ${toMark.length} burn(s) paid on Cardano${toMark.map((b) => `\n  burn ${b.id.slice(0, 16)}…  paid in ${paidOnCardano.get(b.id)!.slice(0, 16)}…`).join('')}`);
const b = plan.books;
for (const line of booksLines({ held: BigInt(b.held), outstanding: BigInt(b.outstanding), pendingMints: BigInt(b.pendingMints), pendingPayouts: BigInt(b.pendingPayouts), young: BigInt(b.young) }, unitName(config.cardano.asset))) console.log(line);
console.log(`Wrote ${out}.`);
process.exit(b.balanced ? 0 : 4);
