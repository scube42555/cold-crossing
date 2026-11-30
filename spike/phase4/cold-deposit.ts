// Phase 4 spike, question 4 (cold side, offline): wrap NIGHT into wNIGHT from a wallet whose keys never go online.
//
//   COLD_MNEMONIC=... unshare -rn node_modules/.bin/tsx spike/phase4/cold-deposit.ts <amount in STAR> \
//       [cold-contract.feed.json] [cold-unshielded.snapshot.json] [tx.hex]
//
// 1. Build wnight's deposit(amount, nonce) from the contract feed with Midnight.js (createUnprovenCallTxFromInitialStates):
//    the call, and the mint of `amount` wNIGHT to this wallet's own shielded key, encrypted to it.
// 2. Prove it here: the contract proof (zkir v3) and the minted output's (zkir v2). About 2.5 minutes on the hot laptop.
// 3. Balance the NIGHT only, offline, with the wallet SDK and the hot-watch snapshot, as cold-transfer does: the facade adds
//    this wallet's NIGHT inputs and change, and they are signed here. Its proving service is a stub that refuses: the
//    balancing part has no proofs to make.
// 4. Write tx.hex. sponsor-submit then adds the DUST fee (tokenKindsToBalance ['dust']) and submits.
//
// A prototype: key files are read by name (not yet pinned), the feed is not checked against the chain, and it runs from
// the repository (the bundle does not carry Midnight.js or zkir-v3).
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { firstValueFrom, timeout } from 'rxjs';
import * as L from '@midnightntwrk/ledger-v9';
import { DustWallet, ProtocolVersion, ShieldedWallet, UnshieldedWallet, WalletFacade, WalletTransaction } from '@midnightntwrk/wallet-sdk';
import { createUnprovenCallTxFromInitialStates } from '@midnight-ntwrk/midnight-js-contracts';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState } from '@midnight-ntwrk/midnight-js-types';
import { NETWORK, coldEndpoints, walletConfig } from 'cold-crossing/config.js';
import { fromHex, toHex } from 'cold-crossing/hex.js';
import { deriveAndWipe, readSeed } from 'cold-crossing/keys.js';
import { assertLedger9, assertSnapshotFor, inspectSnapshot } from 'cold-crossing/snapshot.js';
import { NIGHT, formatNight } from 'cold-crossing/txinfo.js';
import { elapsed, localStamp } from 'cold-crossing/timefmt.js';
import { CompiledWnight, zkConfigPath } from '../../packages/contract/src/index.js';
import { makeProver } from './prover.js';

const startedAt = Date.now();
const [amountText, feedPath = 'cold-contract.feed.json', snapshotPath = 'cold-unshielded.snapshot.json', outPath = 'tx.hex'] = process.argv.slice(2);
if (!amountText || !/^[1-9][0-9]*$/.test(amountText)) throw new Error('Usage: cold-deposit.ts <amount in STAR, digits only> [feed] [snapshot] [out]');
const amount = BigInt(amountText);
if (amount >= 2n ** 64n) throw new Error('A single deposit is at most 2^64 - 1 STAR (the mint is a Uint<64>).');
const ttlMinutes = Number(process.env.TTL_MINUTES ?? '60');

// Everything public is checked before any key is touched.
const feed = JSON.parse(readFileSync(feedPath, 'utf8')) as {
  kind: string; network: string; contractAddress: string; readAt: string; contractState: string; zswapChainState: string; ledgerParameters: string;
};
if (feed.kind !== 'wnight-contract-feed') throw new Error(`${feedPath} is not a wnight contract feed.`);
if (feed.network !== NETWORK) throw new Error(`The feed is for ${feed.network}, not ${NETWORK}.`);
const feedAgeMin = (Date.now() - Date.parse(feed.readAt)) / 60_000;
const snapshot = readFileSync(snapshotPath, 'utf8');
const info = inspectSnapshot(snapshot);
assertSnapshotFor(info, { network: NETWORK });
assertLedger9(info);

const keys = deriveAndWipe(readSeed('COLD'));
const ownAddress = keys.unshieldedKeystore.getBech32Address().asString();
assertSnapshotFor(info, { network: NETWORK, address: ownAddress });
const available = info.available.get(NIGHT) ?? 0n;
if (amount > available) throw new Error(`The snapshot holds ${formatNight(available)} NIGHT, less than ${formatNight(amount)}.`);
const zswapKeys = L.ZswapSecretKeys.fromSeed(keys.seeds.shielded);

console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log(`Network:   ${NETWORK}`);
console.log(`Contract:  ${feed.contractAddress} (feed read ${feedAgeMin.toFixed(0)} min ago)`);
console.log(`From:      ${ownAddress} (${formatNight(available)} NIGHT in the snapshot)`);
console.log(`Wrap:      ${amount} STAR (${formatNight(amount)} NIGHT) into ${formatNight(amount)} wNIGHT, minted to this wallet's shielded key`);
console.log(`Expires:   ${localStamp(new Date(Date.now() + ttlMinutes * 60_000))} (TTL ${ttlMinutes} min); the DUST fee is paid by the sponsor`);
if (feedAgeMin > 30) console.warn('WARNING: the feed is over 30 minutes old. Any deposit or redeem since then makes this call fail (harmlessly). Make a new one.');
if (info.pendingCount > 0) console.warn(`WARNING: the snapshot lists ${info.pendingCount} pending UTXO(s).`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Type SEND to build, prove and sign: ');
rl.close();
if (answer.trim() !== 'SEND') {
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

// 1. The call.
const call = await createUnprovenCallTxFromInitialStates(
  new NodeZkConfigProvider<'deposit' | 'redeem'>(zkConfigPath),
  {
    compiledContract: CompiledWnight,
    circuitId: 'deposit',
    contractAddress: feed.contractAddress,
    args: [amount, new Uint8Array(randomBytes(32))],
    coinPublicKey: zswapKeys.coinPublicKey,
    initialContractState: SerializedContractState.fromBytes('v9', fromHex(feed.contractState)),
    initialZswapChainState: SerializedZswapChainState.fromBytes('v9', fromHex(feed.zswapChainState)),
    ledgerParameters: SerializedLedgerParameters.fromBytes('v9', fromHex(feed.ledgerParameters)),
    config: { networkId: NETWORK, ttlSeconds: ttlMinutes * 60 },
  } as never,
  zswapKeys.encryptionPublicKey,
);
const priv = (call as { private: { unprovenTx: { deserialize(m: object): L.UnprovenTransaction }; newCoins: unknown[] } }).private;
const unproven = priv.unprovenTx.deserialize({ v9: L.Transaction });
console.log(`Built the call: ${priv.newCoins.length} new coin(s) for this wallet.`);

// 2. Prove the call and the mint here.
const { provider, asked } = makeProver();
const p0 = performance.now();
console.log(`Proving (started ${localStamp(new Date())}); the machine is busy until it finishes...`);
const unbound = await unproven.prove(provider, L.CostModel.initialCostModel());
console.log(`Proved in ${elapsed(performance.now() - p0)} (${asked.filter((a) => a.startsWith('key')).length} key lookups).`);

// 3. Balance NIGHT only, offline, from the snapshot, and sign.
let stubCalled = false;
const refuse = (what: string) => () => {
  stubCalled = true;
  return Promise.reject(new Error(`${what} requested while balancing; the balancing part should need no proof`));
};
const coldProving = {
  prove: (transaction: unknown) =>
    (transaction as { prove: (p: unknown, c: unknown) => Promise<unknown> }).prove(
      { prove: refuse('Proof'), check: refuse('Proof check'), lookupKey: refuse('Proving key lookup') },
      L.CostModel.initialCostModel(),
    ),
} as never;
const coldSubmission = { submitTransaction: () => Promise.reject(new Error('Submission is disabled on the cold machine')), close: () => Promise.resolve() } as never;
console.log('Starting the wallets offline (connection errors from them are expected).');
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
  throw new Error('The wallets are not settled on ledger 9. Take a new snapshot with hot-watch.');
}
const active = state.activeProtocolVersion;
let stage = 'balancing the NIGHT';
let hex: string;
try {
  const recipe = await facade.balanceUnboundTransaction(WalletTransaction.adopt('Unbound', unbound as never, active), {
    ttl: new Date(Date.now() + ttlMinutes * 60_000),
    tokenKindsToBalance: ['unshielded'],
  });
  stage = 'signing';
  const signed = await facade.signRecipe(recipe, keys.unshieldedKeystore.signDataAsync);
  stage = 'binding (finalizing)';
  const finalized = await facade.finalizeRecipe(signed);
  hex = toHex((finalized as unknown as { serialize(): Uint8Array }).serialize());
} catch (err) {
  console.error(`Failed while ${stage}: ${err instanceof Error ? err.message : String(err)}`);
  console.error(`The balancing proof stub was ${stubCalled ? 'CALLED' : 'not called'}. Nothing was written.`);
  process.exit(1);
}
writeFileSync(outPath, hex, { mode: 0o600 });
console.log(`Wrote ${outPath} (${hex.length / 2} bytes). The balancing proof stub was ${stubCalled ? 'CALLED (unexpected)' : 'not called'}.`);
console.log('Take it to the hot machine and run sponsor-submit before it expires.');
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
