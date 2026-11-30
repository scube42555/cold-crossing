// Phase 4 spike, question 1 (MERGE-PLAN.md section 5): how long WASM proving of wnight's deposit and redeem takes, and how
// much memory, on Node 22 with no network. Offline and secret-free: throwaway keys drawn here, a contract state made by
// running the compiled constructor (and one deposit) locally, the contract's own key files from packages/contract, and
// the zk parameters from prover-keys/.
//
//   npx tsx spike/phase4/prove-contract.ts deposit|redeem          (run it under `unshare -rn` to show it needs no network)
//
// Prints what the prover asked for, the proving time, and the process's peak RSS. Writes nothing.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as L from '@midnightntwrk/ledger-v9';
import * as Z2 from '@midnightntwrk/zkir-v2';
import * as Z3 from '@midnightntwrk/zkir-v3';
import { createUnprovenCallTxFromInitialStates } from '@midnight-ntwrk/midnight-js-contracts';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState } from '@midnight-ntwrk/midnight-js-types';
import {
  ContractOperation,
  createCircuitContext,
  createConstructorContext,
  encodeUserAddress,
  sampleContractAddress,
} from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import { CompiledWnight, Contract, pureCircuits, zkConfigPath } from '../../packages/contract/src/index.js';
import { freshCoin, tokenColor } from '../../packages/contract/src/test/coins.js';

const circuit = (process.argv[2] ?? 'deposit') as 'deposit' | 'redeem';
if (circuit !== 'deposit' && circuit !== 'redeem') throw new Error('usage: prove-contract.ts deposit|redeem');
const NETWORK = 'preprod';
const t = () => performance.now();
const mib = (kib: number) => `${(kib / 1024).toFixed(0)} MiB`;

// --- key material: the contract's circuits (zkir v3) and zswap's (zkir v2), and the zk parameters ----------------------
const ROOT = join(import.meta.dirname, '..', '..');
const keys = join(zkConfigPath, 'keys');
const zkir = join(zkConfigPath, 'zkir');
const pk = join(ROOT, 'prover-keys');
const files: Record<string, { prover: string; verifier: string; ir: string }> = {
  deposit: { prover: join(keys, 'deposit.prover'), verifier: join(keys, 'deposit.verifier'), ir: join(zkir, 'deposit.bzkir') },
  redeem: { prover: join(keys, 'redeem.prover'), verifier: join(keys, 'redeem.verifier'), ir: join(zkir, 'redeem.bzkir') },
  'midnight/zswap/spend': { prover: join(pk, 'spend.prover'), verifier: join(pk, 'spend.verifier'), ir: join(pk, 'spend.bzkir') },
  'midnight/zswap/output': { prover: join(pk, 'output.prover'), verifier: join(pk, 'output.verifier'), ir: join(pk, 'output.bzkir') },
};
const asked: string[] = [];
// Contract circuits are asked for as 'contract:<address>/<circuit>?vk=<hash>'; zswap's as 'midnight/zswap/<circuit>'.
const circuitFor = (location: string) => files[location] ?? files[/^contract:[0-9a-f]+\/([A-Za-z0-9_]+)\?/.exec(location)?.[1] ?? ''];
const km = {
  lookupKey: async (location: string) => {
    asked.push(`key ${location}`);
    const f = circuitFor(location);
    if (!f) return undefined;
    return { proverKey: readFileSync(f.prover), verifierKey: readFileSync(f.verifier), ir: readFileSync(f.ir) };
  },
  getParams: async (k: number) => {
    asked.push(`params k=${k}`);
    return readFileSync(join(pk, `bls_midnight_2p${k}`));
  },
};
const V3 = new TextEncoder().encode('midnight:ir-source[v3-generic]:');
const isV3 = (ir: Uint8Array) => ir.length >= V3.length && V3.every((b, i) => ir[i] === b);
const v2 = Z2.provingProvider(km);
const v3 = Z3.provingProvider(km);
const pick = async (location: string) => {
  const m = await km.lookupKey(location);
  return m && isV3(m.ir) ? v3 : v2;
};
/** One proving provider for both: zkir v3 for the contract's circuits, v2 for zswap's (as the SDK's WasmProver routes). */
const provider = {
  lookupKey: km.lookupKey,
  check: async (preimage: Uint8Array, location: string) => (await pick(location)).check(preimage, location),
  prove: async (preimage: Uint8Array, location: string, overwrite?: bigint) => (await pick(location)).prove(preimage, location, overwrite),
} as unknown as L.ProvingProvider;

// --- a contract state, made locally --------------------------------------------------------------------------------------
const zswapKeys = L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
const coinPublicKey = zswapKeys.coinPublicKey;
const contract = new Contract({});
const address = sampleContractAddress();
const init = await contract.initialState(createConstructorContext(undefined, coinPublicKey));
const state = init.currentContractState;
// As a deploy does: register each circuit's verifier key, without which a call has nothing to be verified against.
for (const c of ['deposit', 'redeem']) {
  const op = new ContractOperation();
  op.verifierKey = new Uint8Array(readFileSync(files[c]!.verifier));
  state.setOperation(c, op);
}
if (circuit === 'redeem') {
  // Redeem needs wNIGHT in supply: run one deposit through the runtime first, as an earlier transaction would have.
  const ctx = createCircuitContext<undefined>({ circuitId: 'deposit', contractAddress: address, coinPublicKeyOrZswapState: coinPublicKey, contractState: state.data, privateState: undefined });
  const out = await contract.impureCircuits.deposit(ctx, 5_000_000n, new Uint8Array(randomBytes(32)));
  state.data = out.context.callContext.currentQueryContext.state;
}

const color = tokenColor(pureCircuits.wnightDomain(), address);
const recipient = { bytes: encodeUserAddress(Buffer.from(randomBytes(32)).toString('hex')) };
const args = circuit === 'deposit' ? [1_000_000n, new Uint8Array(randomBytes(32))] : [freshCoin(color, 1_000_000n), recipient];

const t0 = t();
const call = await createUnprovenCallTxFromInitialStates(
  new NodeZkConfigProvider<'deposit' | 'redeem'>(zkConfigPath),
  {
    compiledContract: CompiledWnight,
    circuitId: circuit,
    contractAddress: address,
    args,
    coinPublicKey,
    initialContractState: SerializedContractState.fromBytes('v9', state.serialize()),
    initialZswapChainState: SerializedZswapChainState.fromBytes('v9', new L.ZswapChainState().serialize()),
    ledgerParameters: SerializedLedgerParameters.fromBytes('v9', L.LedgerParameters.initialParameters().serialize()),
    config: { networkId: NETWORK, ttlSeconds: 3600 },
  } as never,
  zswapKeys.encryptionPublicKey,
);
const priv = (call as { private: { unprovenTx: { deserialize(m: object): L.UnprovenTransaction }; newCoins: unknown[] } }).private;
const unproven = priv.unprovenTx.deserialize({ v9: L.Transaction });
const built = t() - t0;
console.log(`${circuit}: unproven transaction built in ${built.toFixed(0)} ms`);
console.log(`  new coins for the caller: ${priv.newCoins.length}; intents: ${unproven.intents?.size ?? 0}`);
console.log(`  guaranteed shielded: ${unproven.guaranteedOffer?.inputs.length ?? 0} input(s), ${unproven.guaranteedOffer?.outputs.length ?? 0} output(s), ${unproven.guaranteedOffer?.transients.length ?? 0} transient(s)`);
console.log(`  fallible shielded:   ${[...(unproven.fallibleOffer?.values() ?? [])].map((o) => `${o.inputs.length} in / ${o.outputs.length} out / ${o.transients.length} transient`).join('; ') || 'none'}`);

// Question 2: does the minted coin carry a ciphertext for the caller? Apply the offer to an empty local state with the
// caller's keys (decryption is the only way `apply` can learn a coin) and with someone else's.
if (circuit === 'deposit' && unproven.guaranteedOffer) {
  const mine = new L.ZswapLocalState().apply(zswapKeys, unproven.guaranteedOffer);
  const other = new L.ZswapLocalState().apply(L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32))), unproven.guaranteedOffer);
  const n = (st: L.ZswapLocalState) => `${st.coins.size} coin(s), ${st.pendingOutputs.size} pending`;
  console.log(`  minted output applied with the caller's keys: ${n(mine)}; with other keys: ${n(other)}`);
  for (const c of mine.coins) console.log(`    found: value ${c.value}, type ${c.type.slice(0, 16)}...`);
}
// Question 3: what the call reads from contract state, and where. A transcript records each read with the value it
// expects (popeq); the ledger re-runs the program against the state at inclusion, so any change to a read field fails it.
for (const [segment, intent] of unproven.intents ?? new Map()) {
  for (const a of intent.actions) {
    const c = a as L.ContractCall<L.PreProof>;
    if (!('guaranteedTranscript' in c)) continue;
    const show = (name: string, tr: L.Transcript<L.AlignedValue> | undefined) => {
      if (!tr) return console.log(`  intent ${segment}, ${String(c.entryPoint)}: ${name} transcript: none`);
      const ops = tr.program.map((op) => (typeof op === 'string' ? op : Object.keys(op)[0]));
      const counts = ops.reduce<Record<string, number>>((m, o) => ((m[o!] = (m[o!] ?? 0) + 1), m), {});
      console.log(`  intent ${segment}, ${String(c.entryPoint)}: ${name} transcript: ${tr.program.length} ops ${JSON.stringify(counts)}`);
      const e = tr.effects;
      console.log(`    effects: claimed nullifiers ${e.claimedNullifiers.length}, shielded receives ${e.claimedShieldedReceives.length}, shielded spends ${e.claimedShieldedSpends.length}, mints ${e.shieldedMints.size}, unshielded inputs ${e.unshieldedInputs.size}, outputs ${e.unshieldedOutputs.size}, claimed unshielded spends ${e.claimedUnshieldedSpends.size}`);
    };
    show('guaranteed', c.guaranteedTranscript);
    show('fallible', c.fallibleTranscript);
  }
  console.log(`  intent ${segment}: unshielded guaranteed ${intent.guaranteedUnshieldedOffer ? 'yes' : 'none'}, fallible ${intent.fallibleUnshieldedOffer ? 'yes' : 'none'}`);
}
if (process.env.SKIP_PROVE) process.exit(0);
const p0 = t();
const proven = await unproven.prove(provider, L.CostModel.initialCostModel());
const proveMs = t() - p0;
const bytes = proven.bind().serialize();
console.log(`  proved in ${(proveMs / 1000).toFixed(1)} s; ${bytes.length} bytes once bound`);
console.log(`  prover asked for: ${asked.join(', ')}`);
const ru = process.resourceUsage();
console.log(`  peak RSS ${mib(ru.maxRSS)}; CPU user ${(ru.userCPUTime / 1e6).toFixed(1)} s, system ${(ru.systemCPUTime / 1e6).toFixed(1)} s; Node ${process.version}`);
