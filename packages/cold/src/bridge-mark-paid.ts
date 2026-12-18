// Cold: mark a burn as paid in bridge.compact once its payout is on Cardano (BRIDGE-DESIGN.md phase B4, step d). Offline.
//   MIDNIGHT_NETWORK=preview
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-mark-paid.js [--config bridge-config.json] [--input bridge-payout-input.json] [--feed cold-contract.feed.json]
//                                 [--keys prover-keys] [--bridge <folder>] [--out tx.hex]
// Takes the first burn still waiting in the contract whose payout is on Cardano (a payout in the fresh payout input
// whose sealed burn id opens to it), and after a typed MARK proves markPaid with the operator's secret. Writes tx.hex;
// the sponsor submits it on Midnight Preview.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgePinsFor } from './bridgecontracts.js';
import { bridgeIndexOf, deriveOperatorKeys, openAsOperator, operatorCommitmentOf } from './bridgeops.js';
import type { PayoutInput } from './bridgepayout.js';
import { buildContractCall } from './coldcontract.js';
import { NETWORK } from './config.js';
import { toHex } from './hex.js';
import { elapsed, localStamp } from './timefmt.js';
import { checkFinal, importCheckedContract, loadKeyFiles, proveCall, readContractFeed, sha256hex } from './wnightcold.js';
import { type BridgeNetworks, bridgeNetworksHere } from './bridgenet.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
const startedAt = Date.now();
const now = new Date();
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
const input = JSON.parse(readFileSync(flag('input', 'bridge-payout-input.json'), 'utf8')) as PayoutInput;
if (config.midnight?.contractAddress !== pinned || input.kind !== 'bridge-payout-input' || input.contractAddress !== pinned || input.lockAddress !== config.cardano.lockAddress) {
  stop('The config or the payout input is not for the pinned bridge contract.');
}
const { states, ageMinutes } = readContractFeed(flag('feed', 'cold-contract.feed.json'), NETWORK, now, pins!);
const files = await loadKeyFiles(flag('keys', 'prover-keys'), flag('bridge', 'bridge'), pins!);
type Burn = { amount: bigint; dest: Uint8Array };
const mod = await importCheckedContract<{
  Contract: new (w: object) => never;
  ledger: (s: unknown) => { operator: Uint8Array; burns: { [Symbol.iterator](): Iterator<[Uint8Array, Burn]> } };
}>(files);
const onChain = mod.ledger(R.ContractState.deserialize(states.contractState.serialize()).data);

const phrase = process.env.BRIDGE_OPERATOR_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_OPERATOR_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_OPERATOR_MNEMONIC is not set or not a valid phrase.');
const op = deriveOperatorKeys(CSL, phrase!, index);
if (toHex(operatorCommitmentOf(op.mintSecret)) !== toHex(onChain.operator)) stop("This phrase is not the bridge's operator.");

const paidOnCardano = new Map<string, string>();
for (const p of input.payouts) {
  try {
    paidOnCardano.set(toHex(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(p.sealedHex, 'hex')))), p.txHash);
  } catch {
    /* not for this operator */
  }
}
const toMark = [...onChain.burns].map(([id, b]) => ({ id: toHex(id), amount: b.amount })).filter((b) => paidOnCardano.has(b.id));
const burn = toMark[0];
if (!burn) {
  console.log('Nothing to mark: no burn still waiting in the contract has a payout on Cardano in this payout input (make a fresh one after the payout lands).');
  process.exit(0);
}
const ttl = new Date(now.getTime() + 60 * 60_000);
console.log(`Contract:  bridge ${index}, ${pinned} (feed read ${ageMinutes.toFixed(0)} min ago)`);
console.log(`Burn:      ${burn.id}  (${burn.amount} units), paid on Cardano ${nets!.cardano} in ${paidOnCardano.get(burn.id)}`);
console.log(`Expires:   ${localStamp(ttl)}`);
console.log('Proving:   here, in WebAssembly: about 1 minute (58 s on Tails, 2026-12-14)');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Type MARK to build and prove markPaid for this burn: ');
rl.close();
if (answer.trim() !== 'MARK') stop('Cancelled. Nothing was built.');
const caller = ledgerV9.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
let bytes: Uint8Array;
try {
  const contract = new mod.Contract({ operatorSecret: ({ privateState }: { privateState: { secret: Uint8Array } }) => [privateState, privateState.secret] });
  const built = await buildContractCall(ledgerV9 as never, R, contract as never, states as never, {
    circuitId: 'markPaid',
    args: [Uint8Array.from(Buffer.from(burn.id, 'hex'))],
    coinPublicKey: caller.coinPublicKey,
    encryptionPublicKey: caller.encryptionPublicKey,
    networkId: NETWORK,
    ttl,
    now,
    privateState: { secret: op.mintSecret },
  }, sha256hex);
  const p0 = Date.now();
  console.log(`Proving (started ${localStamp(new Date())})...`);
  const proven = await proveCall(built.tx as never, files, states.address, [], pins!);
  console.log(`Proved in ${elapsed(Date.now() - p0)}.`);
  bytes = proven.bind().serialize();
  checkFinal(ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', bytes), NETWORK);
} catch (err) {
  stop(`Failed: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
} finally {
  try {
    caller.clear();
  } catch {
    /* already cleared */
  }
}
const out = flag('out', 'tx.hex');
writeFileSync(out, toHex(bytes!), { mode: 0o600 });
console.log(`Wrote ${out} (${bytes!.length} bytes, sha256 ${sha256hex(bytes!)}). Take it to the hot machine: MIDNIGHT_NETWORK=preview sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
