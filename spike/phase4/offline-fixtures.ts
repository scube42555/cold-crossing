// Phase 4 spike: stand-ins for an offline dry run of cold-deposit.ts, with a THROWAWAY wallet and nothing from the chain.
//   COLD_MNEMONIC=<throwaway> unshare -rn node_modules/.bin/tsx spike/phase4/offline-fixtures.ts <dir>
// Writes <dir>/cold-unshielded.snapshot.json (the SDK's own watch-only snapshot for that wallet, with one invented
// 10 NIGHT UTXO added) and <dir>/cold-contract.feed.json (a wnight state made by the compiled constructor, with the
// verifier keys registered). The result proves the cold pipeline builds, proves, balances and signs offline; it cannot
// be submitted (the UTXO and the contract do not exist).
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as L from '@midnightntwrk/ledger-v9';
import { DefaultForkSchedule, PublicKey, UnshieldedWallet } from '@midnightntwrk/wallet-sdk';
import { ContractOperation, createCircuitContext, createConstructorContext, sampleContractAddress } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import { NETWORK, coldEndpoints, walletConfig } from 'cold-crossing/config.js';
import { toHex } from 'cold-crossing/hex.js';
import { deriveAndWipe, readSeed } from 'cold-crossing/keys.js';
import { NIGHT } from 'cold-crossing/txinfo.js';
import { Contract } from '../../packages/contract/src/index.js';
import { files } from './prover.js';

const dir = process.argv[2];
if (!dir) throw new Error('usage: offline-fixtures.ts <dir>');
const keys = deriveAndWipe(readSeed('COLD'));
const address = keys.unshieldedKeystore.getBech32Address().asString();

const watcher = await UnshieldedWallet({ ...walletConfig(coldEndpoints()), forks: DefaultForkSchedule }).startWithPublicKey(
  PublicKey.fromKeyStore(keys.unshieldedKeystore),
);
const snap = JSON.parse(await watcher.serializeState()) as { state: { availableUtxos: unknown[] }; networkId: string; protocolVersion?: string };
console.log(`watch-only snapshot as written offline: format ${(snap as { version?: string }).version}, protocol ${snap.protocolVersion}`);
snap.protocolVersion = '2001100'; // as hot-watch writes it after a sync on ledger 9
snap.state.availableUtxos.push({
  utxo: { value: '10000000', owner: address, type: NIGHT, intentHash: toHex(new Uint8Array(randomBytes(32))), outputNo: 0 },
  meta: { ctime: new Date(Date.now() - 3_600_000).toISOString(), registeredForDustGeneration: false },
});
writeFileSync(join(dir, 'cold-unshielded.snapshot.json'), JSON.stringify(snap));

const init = await new Contract({}).initialState(createConstructorContext(undefined, L.ZswapSecretKeys.fromSeed(keys.seeds.shielded).coinPublicKey));
const state = init.currentContractState;
for (const c of ['deposit', 'redeem']) {
  const op = new ContractOperation();
  op.verifierKey = new Uint8Array(readFileSync(files[c]!.verifier));
  state.setOperation(c, op);
}
// One earlier deposit of 50 NIGHT, run in the runtime, so a redeem has supply to draw on.
const contractAddress = sampleContractAddress();
const ctx = createCircuitContext<undefined>({
  circuitId: 'deposit', contractAddress, coinPublicKeyOrZswapState: '00'.repeat(32), contractState: state.data, privateState: undefined,
});
state.data = (await new Contract({}).impureCircuits.deposit(ctx, 50_000_000n, new Uint8Array(randomBytes(32)))).context.callContext.currentQueryContext.state;
writeFileSync(
  join(dir, 'cold-contract.feed.json'),
  JSON.stringify({
    kind: 'wnight-contract-feed',
    version: 0,
    network: NETWORK,
    contractAddress,
    protocolVersion: 2001100,
    readAt: new Date().toISOString(),
    contractState: toHex(state.serialize()),
    zswapChainState: toHex(new L.ZswapChainState().serialize()),
    ledgerParameters: toHex(L.LedgerParameters.initialParameters().serialize()),
  }),
);
console.log(`Wrote the stand-in snapshot (${address}, network ${snap.networkId}) and feed to ${dir}.`);
process.exit(0);
