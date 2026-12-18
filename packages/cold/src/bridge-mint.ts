// Cold: the bridge operator's mint (BRIDGE-DESIGN.md phase B3, step f). Offline. Takes the first lock in the relay's
// scan that the contract has not minted for, opens its sealed destination, shows it, and after a typed MINT builds and
// proves bridge.compact's mint with the operator's secret as the witness: the shielded coin goes to the destination,
// its note encrypted to the destination's key (spike B0, O1). Writes tx.hex; the sponsor submits it (sponsor-submit),
// paying the fee in DUST on Midnight Preview.
//
//   MIDNIGHT_NETWORK=preview
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-mint.js [--config bridge-config.json] [--pending bridge-pending.json] [--feed cold-contract.feed.json]
//                            [--keys prover-keys] [--bridge <folder with the bridge contract's files>] [--out tx.hex]
//                            [--lock <txHash#index>]
// --lock: this lock instead of the first (optical_cold.py settle takes them in random order); refused unless it is in
// the scan and not minted yet.
//
// Checked before the phrase is read: the config names the pinned bridge contract; the scan is for it; the contract feed
// is for it with the pinned verifier keys (core/bridgepins.ts); the contract's files are accepted by hash only. After:
// the phrase's commitment is the contract's operator (a wrong phrase stops here); a lock already minted is skipped (its
// keyed hash is in the contract's `minted`); the size is one of the contract's own.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { MidnightBech32m, ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey } from '@midnightntwrk/wallet-sdk';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgePinsFor } from './bridgecontracts.js';
import { type BridgePending, bridgeIndexOf, deriveOperatorKeys, destinationFromPayload, lockKey, openAsOperator, operatorCommitmentOf } from './bridgeops.js';
import { LOCK_ID, lockId } from './bridgesettle.js';
import { buildContractCall } from './coldcontract.js';
import { NETWORK, NETWORK_ID } from './config.js';
import { toHex } from './hex.js';
import { elapsed, localStamp } from './timefmt.js';
import { checkFinal, importCheckedContract, loadKeyFiles, proveCall, readContractFeed, sha256hex } from './wnightcold.js';
import { unitsText } from './bridgeunit.js';
import { type BridgeNetworks, bridgeNetworksHere } from './bridgenet.js';

const startedAt = Date.now();
const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const configPath = flag('config', 'bridge-config.json');
const pendingPath = flag('pending', 'bridge-pending.json');
const feedPath = flag('feed', 'cold-contract.feed.json');
const keysDir = flag('keys', 'prover-keys');
const bridgeDir = flag('bridge', 'bridge');
const outPath = flag('out', 'tx.hex');
const picked = flag('lock', '');
const ttlMinutes = Number(process.env.TTL_MINUTES ?? '60');
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 120) stop('TTL_MINUTES must be between 0 and 120.');
if (picked && !LOCK_ID.test(picked)) stop('--lock is <transaction hash>#<output index>.');

// ---- Untrusted inputs first, before the phrase is read. ----
const now = new Date();
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (config?.kind !== 'bridge-config') stop(`${configPath} is not a bridge-config file.`);
let index = 0;
let pins: ReturnType<typeof bridgePinsFor>;
let nets: BridgeNetworks;
try {
  index = bridgeIndexOf(config);
  nets = bridgeNetworksHere(config, NETWORK, process.env.ALLOW_MAINNET === '1');
  pins = bridgePinsFor(nets.midnight, index);
} catch (e) {
  stop(`${configPath}: ${e instanceof Error ? e.message : String(e)}`);
}
const pinned = pins!.contracts[nets!.midnight]!;
if (config.midnight?.contractAddress !== pinned) stop(`${configPath} is not the config of bridge ${index}'s pinned contract ${pinned}.`);
const pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as BridgePending;
if (pending.kind !== 'bridge-pending' || pending.version !== 1 || pending.contractAddress !== pinned || pending.lockAddress !== config.cardano.lockAddress) {
  stop(`${pendingPath} is not a bridge-scan file for this bridge.`);
}
const { feed, states, ageMinutes } = readContractFeed(feedPath, NETWORK, now, pins!);
const files = await loadKeyFiles(keysDir, bridgeDir, pins!);
type BridgeModule = {
  Contract: new (w: object) => never;
  ledger: (s: unknown) => { operator: Uint8Array; minted: { member(k: Uint8Array): boolean }; size1: bigint; size2: bigint; size3: bigint; totalMinted: bigint; mints: bigint };
  pureCircuits: { bridgeDomain(): Uint8Array };
};
const mod = await importCheckedContract<BridgeModule>(files);
const onChain = mod.ledger(R.ContractState.deserialize(states.contractState.serialize()).data);
const sizes = [onChain.size1, onChain.size2, onChain.size3];
const color = R.rawTokenType(mod.pureCircuits.bridgeDomain(), states.address);

// ---- The operator's phrase. ----
const phrase = process.env.BRIDGE_OPERATOR_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_OPERATOR_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_OPERATOR_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC');
const op = deriveOperatorKeys(CSL, phrase!, index);
if (toHex(operatorCommitmentOf(op.mintSecret)) !== toHex(onChain.operator)) stop("This phrase is not the bridge's operator: its commitment is not the contract's.");

// The first lock not minted yet, or the one asked for.
const notMinted = pending.locks.filter((l) => !onChain.minted.member(lockKey(op.lockSalt, l.txHash, l.index)));
const lock = picked ? notMinted.find((l) => lockId(l) === picked) : notMinted[0];
if (picked && !lock) {
  console.error(`Lock ${picked.slice(0, 16)}…#${picked.split('#')[1]} is not waiting to be minted: not in the scan, or minted already. Nothing was built.`);
  process.exit(3);
}
if (!lock) {
  console.log(`Nothing to mint: the scan lists ${pending.locks.length} lock(s), all minted already.`);
  process.exit(0);
}
const amount = BigInt(lock.quantity);
if (!sizes.includes(amount)) stop(`Lock ${lock.txHash.slice(0, 16)}…#${lock.index}: ${amount} units is not one of the contract's sizes.`);
let dest: { coinPublicKeyHex: string; encryptionPublicKeyHex: string };
try {
  dest = destinationFromPayload(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(lock.sealedHex, 'hex'))));
} catch (e) {
  stop(`Lock ${lock.txHash.slice(0, 16)}…#${lock.index}: its destination does not open (${e instanceof Error ? e.message : String(e)}). Not minting it.`);
}
const destAddress = MidnightBech32m.encode(
  NETWORK_ID,
  new ShieldedAddress(ShieldedCoinPublicKey.fromHexString(dest!.coinPublicKeyHex), ShieldedEncryptionPublicKey.fromHexString(dest!.encryptionPublicKeyHex)),
).asString();

const ttl = new Date(now.getTime() + ttlMinutes * 60_000);
console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log(`Network:   ${nets!.label}`);
console.log(`Contract:  bridge ${index}, ${states.address} (pinned; feed read ${ageMinutes.toFixed(0)} min ago; ${onChain.mints} mint(s) so far, ${onChain.totalMinted} units out)`);
console.log(`Lock:      ${lock.txHash}#${lock.index} on Cardano ${nets!.cardano}, block ${lock.blockHeight}, ${localStamp(new Date(lock.blockTime * 1000))}`);
console.log(`           ${notMinted.length} lock(s) not minted yet in the scan; ${picked ? 'this is the one asked for (--lock)' : 'this is the first'}.`);
console.log(`Mint:      ${amount} units (${unitsText(amount, config.cardano.asset)}) as a shielded coin of token ${color.slice(0, 8)}…${color.slice(-8)}`);
console.log(`To:        ${destAddress}`);
console.log('           (the address sealed in the lock: check it is the one the lock was meant for)');
console.log(`Expires:   ${localStamp(ttl)}  (TTL ${ttlMinutes} minutes)`);
console.log('Proving:   here, in WebAssembly: about 4 minutes (3 min 43 s on Tails, 2026-12-14)');
console.log("Fee:       paid by the hot machine's sponsor wallet");
if (ageMinutes > 30) console.warn('WARNING:   the contract feed is over 30 minutes old. Any mint or burn since then makes this call fail (nothing is lost; make a new feed).');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount and the address above. Type MINT to build and prove: ');
rl.close();
if (answer.trim() !== 'MINT') {
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

// The caller needs a coin key, but gets no coin: a throwaway one, so the operator has no Midnight wallet here.
const caller = ledgerV9.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
let bytes: Uint8Array;
try {
  const contract = new mod.Contract({ operatorSecret: ({ privateState }: { privateState: { secret: Uint8Array } }) => [privateState, privateState.secret] });
  const built = await buildContractCall(
    ledgerV9 as never,
    R,
    contract as never,
    states as never,
    {
      circuitId: 'mint',
      args: [lockKey(op.lockSalt, lock.txHash, lock.index), amount, { bytes: Uint8Array.from(Buffer.from(dest!.coinPublicKeyHex, 'hex')) }, new Uint8Array(randomBytes(32))],
      coinPublicKey: caller.coinPublicKey,
      encryptionPublicKey: caller.encryptionPublicKey,
      networkId: NETWORK,
      ttl,
      now,
      privateState: { secret: op.mintSecret },
      recipients: new Map([[dest!.coinPublicKeyHex, dest!.encryptionPublicKeyHex]]),
    },
    sha256hex,
  );
  if (built.newCoins.length !== 0) throw new Error('The call makes a coin for the caller; a mint makes one only for the destination.');
  const p0 = Date.now();
  console.log(`Proving (started ${localStamp(new Date())}); the machine is busy until it finishes...`);
  const proven = await proveCall(built.tx as never, files, states.address, [], pins!);
  console.log(`Proved in ${elapsed(Date.now() - p0)}.`);
  bytes = proven.bind().serialize();
  // Well formed, proofs verify, and the shielded part nets to minus the minted amount (the contract's mint pays for it).
  checkFinal(ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', bytes), NETWORK, new Map([[color, -amount]]));
  // The destination's wallet can open the coin; nobody else's would (checked with the keys we have: the caller's).
  const offer = ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', bytes).guaranteedOffer!;
  if (new ledgerV9.ZswapLocalState().apply(caller, offer).coins.size !== 0) throw new Error("The minted coin's note opens with the caller's key: not encrypted to the destination.");
} catch (err) {
  console.error(`Failed: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
  process.exit(1);
} finally {
  try {
    caller.clear();
  } catch {
    /* already cleared */
  }
}
if (Date.now() >= ttl.getTime()) stop(`Finished after the expiry (${localStamp(ttl)}). Nothing was written; make a new feed and try again.`);
writeFileSync(outPath, toHex(bytes!), { mode: 0o600 });
console.log(`Wrote ${outPath} (${bytes!.length} bytes, sha256 ${sha256hex(bytes!)}): proofs verify; the contract's proof is checked by the node.`);
console.log(`Take it to the hot machine: MIDNIGHT_NETWORK=${NETWORK} sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Feed:      ${feedPath} (${feed.contractAddress.slice(0, 8)}…), finished ${localStamp(new Date())} (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
