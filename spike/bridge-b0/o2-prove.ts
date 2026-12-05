// Spike B0, O2 with a real proof: build opmint's `mint` with Midnight.js (the operator's secret as a witness) and prove it
// in-process with the WASM provers, offline, as spike/phase4/prove-contract.ts does for wnight. Also O1 again: Midnight.js
// encrypts a third party's note only when given that party's encryption key (additionalCoinEncPublicKeyMappings).
//
//   (cd spike/bridge-b0 && compact compile +0.36.1 opmint.compact managed/opmint)
//   npx tsx spike/bridge-b0/o2-prove.ts          (under `unshare -rn` it shows it needs no network)
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as L from '@midnightntwrk/ledger-v9';
import * as Z2 from '@midnightntwrk/zkir-v2';
import * as Z3 from '@midnightntwrk/zkir-v3';
import { createUnprovenCallTxFromInitialStates } from '@midnight-ntwrk/midnight-js-contracts';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState } from '@midnight-ntwrk/midnight-js-types';
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
import { ContractOperation, createConstructorContext, sampleContractAddress } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import { Contract, pureCircuits } from './managed/opmint/contract/index.js';

const HERE = import.meta.dirname;
const ROOT = join(HERE, '..', '..');
const managed = join(HERE, 'managed', 'opmint');
const pk = join(ROOT, 'prover-keys');
const bytes32 = () => new Uint8Array(randomBytes(32));
type PS = { secret: Uint8Array };

const files: Record<string, { prover: string; verifier: string; ir: string }> = {
  mint: { prover: join(managed, 'keys', 'mint.prover'), verifier: join(managed, 'keys', 'mint.verifier'), ir: join(managed, 'zkir', 'mint.bzkir') },
  'midnight/zswap/spend': { prover: join(pk, 'spend.prover'), verifier: join(pk, 'spend.verifier'), ir: join(pk, 'spend.bzkir') },
  'midnight/zswap/output': { prover: join(pk, 'output.prover'), verifier: join(pk, 'output.verifier'), ir: join(pk, 'output.bzkir') },
};
const circuitFor = (location: string) => files[location] ?? files[/^contract:[0-9a-f]+\/([A-Za-z0-9_]+)\?/.exec(location)?.[1] ?? ''];
const km = {
  lookupKey: async (location: string) => {
    const f = circuitFor(location);
    return f ? { proverKey: readFileSync(f.prover), verifierKey: readFileSync(f.verifier), ir: readFileSync(f.ir) } : undefined;
  },
  getParams: async (k: number) => readFileSync(join(pk, `bls_midnight_2p${k}`)),
};
const V3 = new TextEncoder().encode('midnight:ir-source[v3-generic]:');
const isV3 = (ir: Uint8Array) => ir.length >= V3.length && V3.every((b, i) => ir[i] === b);
const v2 = Z2.provingProvider(km);
const v3 = Z3.provingProvider(km);
const pick = async (location: string) => ((await km.lookupKey(location)) && isV3((await km.lookupKey(location))!.ir) ? v3 : v2);
const provider = {
  lookupKey: km.lookupKey,
  check: async (preimage: Uint8Array, location: string) => (await pick(location)).check(preimage, location),
  prove: async (preimage: Uint8Array, location: string, overwrite?: bigint) => (await pick(location)).prove(preimage, location, overwrite),
} as unknown as L.ProvingProvider;

// --- deploy locally -------------------------------------------------------------------------------------------------------
const opSecret = bytes32();
const operator = L.ZswapSecretKeys.fromSeed(bytes32()); // the caller
const alice = L.ZswapSecretKeys.fromSeed(bytes32()); // the recipient
const witnesses = { operatorSecret: ({ privateState }: { privateState: PS }) => [privateState, privateState.secret] as [PS, Uint8Array] };
const address = sampleContractAddress();
const init = await new Contract<PS>(witnesses as never).initialState(createConstructorContext({ secret: opSecret }, operator.coinPublicKey), pureCircuits.operatorCommitment(opSecret));
const state = init.currentContractState;
const op = new ContractOperation();
op.verifierKey = new Uint8Array(readFileSync(files.mint!.verifier));
state.setOperation('mint', op);

const Compiled = CompiledContract.make('Opmint', Contract).pipe(CompiledContract.withWitnesses(witnesses as never), CompiledContract.withCompiledFileAssets(managed));

const build = async (secret: Uint8Array) =>
  createUnprovenCallTxFromInitialStates(
    new NodeZkConfigProvider<'mint'>(managed),
    {
      compiledContract: Compiled,
      circuitId: 'mint',
      contractAddress: address,
      args: [bytes32(), 100_000_000n, { bytes: Buffer.from(alice.coinPublicKey, 'hex') }, bytes32()],
      coinPublicKey: operator.coinPublicKey,
      initialPrivateState: { secret },
      initialContractState: SerializedContractState.fromBytes('v9', state.serialize()),
      initialZswapChainState: SerializedZswapChainState.fromBytes('v9', new L.ZswapChainState().serialize()),
      ledgerParameters: SerializedLedgerParameters.fromBytes('v9', L.LedgerParameters.initialParameters().serialize()),
      config: { networkId: 'undeployed', ttlSeconds: 3600 },
      // The recipient's encryption key, so the mint's note is readable by Alice. Without it Midnight.js refuses to build
      // (ZswapOutputResolutionError): it never encrypts a third party's coin to the caller by mistake.
      additionalCoinEncPublicKeyMappings: new Map([[alice.coinPublicKey, alice.encryptionPublicKey]]),
    } as never,
    operator.encryptionPublicKey, // the caller's, for coins the call makes for the caller
  );

// A wrong secret fails while the call is built (the circuit's assert), before any proof.
try {
  await build(bytes32());
  console.log('NOT OK - a wrong secret built a call');
  process.exit(1);
} catch (e) {
  console.log(`ok - a wrong secret is refused while building: ${String((e as Error).message).split('\n')[0]}`);
}

const call = await build(opSecret);
const unproven = (call as { private: { unprovenTx: { deserialize(m: object): L.UnprovenTransaction } } }).private.unprovenTx.deserialize({ v9: L.Transaction });
const offer = unproven.guaranteedOffer!;
const seen = (k: L.ZswapSecretKeys) => new L.ZswapLocalState().apply(k, offer).coins.size;
console.log(`ok - built with the operator's secret; outputs ${offer.outputs.length}`);
console.log(`   the mint's note: readable by Alice (recipient): ${seen(alice) > 0}; by the operator (caller): ${seen(operator) > 0}`);

const t0 = performance.now();
const proven = await unproven.prove(provider, L.CostModel.initialCostModel());
const bytes = proven.bind().serialize();
console.log(`ok - proved in ${((performance.now() - t0) / 1000).toFixed(1)} s, ${bytes.length} bytes once bound; peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB`);
const back = L.Transaction.deserialize('signature', 'proof', 'binding', bytes);
const calls = [...back.intents!.values()].flatMap((i) => i.actions);
console.log(`ok - the proved transaction reads back: ${calls.length} contract call(s); the secret is not in its bytes: ${!Buffer.from(bytes).toString('hex').includes(Buffer.from(opSecret).toString('hex'))}`);
