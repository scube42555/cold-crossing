// Run on the COLD machine, offline. Wraps NIGHT into wNIGHT: calls wnight's deposit(amount, nonce), which locks `amount`
// STAR of this wallet's NIGHT in the contract and mints `amount` wNIGHT to this wallet's own shielded key.
//
// Usage: node dist/cold-deposit.js <amount in STAR> [--feed <file>] [--snapshot <file>] [--keys <dir>] [--wnight <dir>] [--out <file>]
//   Defaults: cold-contract.feed.json (hot-contract-feed), cold-unshielded.snapshot.json (hot-watch), prover-keys/, wnight/, tx.hex
//
// 1. The call is built here from the contract feed with compact-runtime (coldcontract.ts), against the pinned contract.
// 2. It is proved here: the contract's deposit proof and the minted coin's output proof (about 3 minutes on a fast
//    laptop, 3 1/2 on the Tails laptop).
// 3. The wallet SDK, offline, adds this wallet's NIGHT inputs and change from the snapshot, as cold-transfer does, and
//    they are signed here. Its proving service refuses: that part needs no proof.
// 4. tx.hex then goes to sponsor-submit, which adds the DUST fee and submits. Afterwards, list the transaction for
//    hot-zswap-feed (sponsor-submit does it) so the cold wallet sees its new wNIGHT.
import { NETWORK, coldEndpoints, walletConfig } from './config.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { firstValueFrom, timeout } from 'rxjs';
import { DustWallet, ProtocolVersion, ShieldedWallet, UnshieldedWallet, WalletFacade, WalletTransaction } from '@midnightntwrk/wallet-sdk';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { deriveAndWipe, readSeed } from './keys.js';
import { toHex } from './hex.js';
import { assertLedger9, assertSnapshotFor, inspectSnapshot } from './snapshot.js';
import { NIGHT, formatNight } from './txinfo.js';
import { elapsed, localStamp } from './timefmt.js';
import { buildContractCall } from './coldcontract.js';
import { checkFinal, loadContract, loadKeyFiles, proveCall, readContractFeed, sha256hex, wnightColor } from './wnightcold.js';

const startedAt = Date.now();
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (!v) throw new Error(`${name} needs a value.`);
  argv.splice(i, 2);
  return v;
};
const feedPath = flag('--feed') ?? 'cold-contract.feed.json';
const snapshotPath = flag('--snapshot') ?? 'cold-unshielded.snapshot.json';
const keysDir = flag('--keys') ?? 'prover-keys';
const wnightDir = flag('--wnight') ?? 'wnight';
const outPath = flag('--out') ?? 'tx.hex';
const [amountText] = argv;
if (!amountText || !/^[1-9][0-9]*$/.test(amountText)) {
  throw new Error('Usage: node dist/cold-deposit.js <amount in STAR, digits only> [--feed <file>] [--snapshot <file>] [--keys <dir>] [--wnight <dir>] [--out <file>]\n  1 NIGHT = 1,000,000 STAR.');
}
const amount = BigInt(amountText);
if (amount >= 2n ** 64n) throw new Error('A single deposit is at most 2^64 - 1 STAR (the mint is a Uint<64>).');
const ttlMinutes = Number(process.env.TTL_MINUTES ?? '60');
if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 120) throw new Error('TTL_MINUTES must be between 0 and 120.');

// ---- Untrusted inputs first, before any key is touched. ----
const now = new Date();
const { feed, states, ageMinutes } = readContractFeed(feedPath, NETWORK, now);
const snapshot = readFileSync(snapshotPath, 'utf8');
const info = inspectSnapshot(snapshot);
assertSnapshotFor(info, { network: NETWORK });
assertLedger9(info);
const files = await loadKeyFiles(keysDir, wnightDir);
const { contract, wnightDomain } = await loadContract(files);
const color = wnightColor(wnightDomain, states.address);

// ---- Keys. ----
const keys = deriveAndWipe(readSeed('COLD'));
const ownAddress = keys.unshieldedKeystore.getBech32Address().asString();
assertSnapshotFor(info, { network: NETWORK, address: ownAddress });
const available = info.available.get(NIGHT) ?? 0n;
if (amount > available) throw new Error(`The snapshot holds ${formatNight(available)} NIGHT, less than ${formatNight(amount)}.`);
const zswap = ledgerV9.ZswapSecretKeys.fromSeed(keys.seeds.shielded);
const clearKeys = () => {
  try {
    zswap.clear();
  } catch {
    /* already cleared */
  }
};
process.on('exit', clearKeys);
process.on('SIGINT', () => process.exit(130));

const ttl = new Date(now.getTime() + ttlMinutes * 60_000);
console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log('');
console.log(`Network:   ${NETWORK}`);
console.log(`Contract:  wnight ${feed.contractAddress} (pinned; feed read ${ageMinutes.toFixed(0)} min ago)`);
console.log(`From:      ${ownAddress}  (${formatNight(available)} NIGHT in the snapshot)`);
console.log(`Lock:      ${amount} STAR (${formatNight(amount)} NIGHT) in the contract`);
console.log(`Mint:      ${formatNight(amount)} wNIGHT (token ${color.slice(0, 8)}...${color.slice(-8)}) to this wallet's own shielded key`);
console.log(`Expires:   ${localStamp(ttl)}  (TTL ${ttlMinutes} minutes)`);
console.log('Proving:   here, in WebAssembly: about 3 minutes on a fast laptop, 3 1/2 on an old one');
console.log("Fee:       paid by the hot machine's sponsor wallet");
if (ageMinutes > 30) console.warn('WARNING:   the contract feed is over 30 minutes old. Any deposit or redeem since then makes this call fail (nothing is lost; make a new feed).');
if (ageMinutes < -5) console.warn('WARNING:   the contract feed is dated in the future by this machine\'s clock. Check the clock: the expiry is counted from it.');
if (info.pendingCount > 0) console.warn(`WARNING:   the snapshot lists ${info.pendingCount} pending UTXO(s): a transaction from this address may be in flight.`);
console.log('');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount above. Type SEND to build, prove and sign: ');
rl.close();
if (answer.trim() !== 'SEND') {
  clearKeys();
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

// 1-2. The call, proved here.
let unbound;
try {
  const built = await buildContractCall(ledgerV9 as never, R, contract, states as never, {
    circuitId: 'deposit',
    args: [amount, new Uint8Array(randomBytes(32))],
    coinPublicKey: zswap.coinPublicKey,
    encryptionPublicKey: zswap.encryptionPublicKey,
    networkId: NETWORK,
    ttl,
    now,
  }, sha256hex);
  if (built.newCoins.length !== 1 || built.newCoins[0]!.value !== amount || built.newCoins[0]!.type !== color) {
    throw new Error('The call does not mint exactly the amount in wNIGHT to this wallet.');
  }
  const p0 = Date.now();
  console.log(`Proving (started ${localStamp(new Date())}); the machine is busy until it finishes...`);
  unbound = await proveCall(built.tx as never, files, states.address);
  console.log(`Proved in ${elapsed(Date.now() - p0)}.`);
} catch (err) {
  console.error(`Failed: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
  process.exit(1);
} finally {
  clearKeys();
}

// 3. NIGHT inputs from the snapshot, offline, signed here. The facade must never prove or submit.
let stubCalled = false;
const refuse = (what: string) => () => {
  stubCalled = true;
  return Promise.reject(new Error(`${what} requested on the cold machine while balancing; that part needs no proof`));
};
const coldProving = {
  prove: (transaction: unknown, protocolVersion: bigint) => {
    if (protocolVersion < ProtocolVersion.V9NativeForkVersion) throw new Error(`The wallet is at protocol version ${protocolVersion}, below ledger 9.`);
    return (transaction as { prove: (p: unknown, c: unknown) => Promise<unknown> }).prove(
      { prove: refuse('Proof'), check: refuse('Proof check'), lookupKey: refuse('Proving key lookup') },
      ledgerV9.CostModel.initialCostModel(),
    );
  },
} as never;
const coldSubmission = { submitTransaction: () => Promise.reject(new Error('Submission is disabled on the cold machine')), close: () => Promise.resolve() } as never;
console.log('Adding the NIGHT inputs offline. Lines saying "Wallet.Sync" or "disconnected" are the wallets failing to reach a network: expected.');
const facade = await WalletFacade.init({
  configuration: walletConfig(coldEndpoints()),
  provingService: () => coldProving,
  submissionService: () => coldSubmission,
  shielded: (cfg) => ShieldedWallet(cfg).startWithSeed(keys.seeds.shielded),
  unshielded: (cfg) => UnshieldedWallet(cfg).restore(snapshot),
  dust: (cfg) => DustWallet(cfg).startWithSeed(keys.seeds.dust),
});
await facade.start(keys.seeds);
const state = await firstValueFrom(facade.state().pipe(timeout(30_000)));
if (state.protocol._tag !== 'Settled' || state.protocol.version < ProtocolVersion.V9NativeForkVersion) {
  throw new Error('The wallets are not settled on ledger 9. Take a new snapshot with hot-watch and try again.');
}
let stage = 'adding the NIGHT inputs';
let bytes: Uint8Array;
try {
  const recipe = await facade.balanceUnboundTransaction(WalletTransaction.adopt('Unbound', unbound as never, state.activeProtocolVersion), {
    ttl,
    tokenKindsToBalance: ['unshielded'],
  });
  stage = 'signing';
  const signed = await facade.signRecipe(recipe, keys.unshieldedKeystore.signDataAsync);
  stage = 'binding';
  bytes = (await facade.finalizeRecipe(signed)).serialize();
  stage = 'checking';
  checkFinal(ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', bytes), NETWORK, new Map([[color, -amount]]));
} catch (err) {
  console.error(`Failed while ${stage}: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
  console.error(`The balancing proof stub was ${stubCalled ? 'CALLED' : 'not called'}.`);
  process.exit(1);
}
if (Date.now() >= ttl.getTime()) {
  console.error(`Finished after the expiry (${localStamp(ttl)}). Nothing was written; make a new feed and try again.`);
  process.exit(1);
}
writeFileSync(outPath, toHex(bytes), { mode: 0o600 });
console.log(`Wrote ${outPath} (${bytes.length} bytes, sha256 ${sha256hex(bytes)}): signatures and proofs verify; the contract's proof is checked by the node.`);
console.log(`Take it to the hot machine and run sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
