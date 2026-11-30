// The cold wnight call builder (packages/cold/src/coldcontract.ts) against Midnight.js, which the phase 4 spike used and
// which landed on Preprod: the same deposit and redeem built both ways, from the same contract state, must agree on the
// transcript (program, effects, gas), the call, every coin commitment, the NIGHT payout and the minted coins. Only the
// random parts differ (output ciphertexts, binding randomness). Offline, throwaway keys, no proving. Needs the compiled
// contract in packages/contract/src/managed/wnight (npm run wnight:compile); skipped without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as L from '@midnightntwrk/ledger-v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { createUnprovenCallTxFromInitialStates } from '@midnight-ntwrk/midnight-js-contracts';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState } from '@midnight-ntwrk/midnight-js-types';
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
import { buildContractCall, type ContractStates } from 'cold-crossing/coldcontract.js';

const managed = new URL('../../packages/contract/src/managed/wnight/', import.meta.url);
const compiled = existsSync(new URL('contract/index.js', managed));
const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x instanceof Map ? [...x] : x instanceof Set ? [...x] : x));

const setup = async () => {
  const { Contract, pureCircuits } = await import(new URL('contract/index.js', managed).href);
  const contract = new Contract({});
  const keys = L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
  const address = R.sampleContractAddress();
  const init = await contract.initialState(R.createConstructorContext(undefined, keys.coinPublicKey));
  const state = init.currentContractState;
  for (const c of ['deposit', 'redeem']) {
    const op = new R.ContractOperation();
    op.verifierKey = new Uint8Array(readFileSync(new URL(`keys/${c}.verifier`, managed)));
    state.setOperation(c, op);
  }
  // One earlier deposit, so a redeem has supply.
  const ctx = R.createCircuitContext<undefined>({ circuitId: 'deposit', contractAddress: address, coinPublicKeyOrZswapState: '00'.repeat(32), contractState: state.data, privateState: undefined });
  state.data = (await contract.impureCircuits.deposit(ctx, 50_000_000n, new Uint8Array(randomBytes(32)))).context.callContext.currentQueryContext.state;
  const ledgerState = L.ContractState.deserialize(state.serialize());
  const states: ContractStates = { address, contractState: ledgerState, zswapChainState: new L.ZswapChainState(), ledgerParameters: L.LedgerParameters.initialParameters() };
  const color = R.encodeRawTokenType(R.rawTokenType(pureCircuits.wnightDomain(), address));
  return { contract, keys, address, states, color, compiledContract: CompiledContract.make('Wnight', Contract).pipe(CompiledContract.withVacantWitnesses, CompiledContract.withCompiledFileAssets(new URL('.', managed).pathname)) };
};

/** Everything that must agree, with the random parts left out. */
const shape = (tx: L.UnprovenTransaction) => {
  const g = tx.guaranteedOffer;
  const intents = [...(tx.intents ?? new Map()).values()];
  assert.equal(intents.length, 1);
  const intent = intents[0]!;
  const calls = intent.actions.map((a: unknown) => {
    const c = a as L.ContractCall<L.PreProof>;
    return { address: c.address, entryPoint: String(c.entryPoint), guaranteed: json(c.guaranteedTranscript), fallible: json(c.fallibleTranscript) };
  });
  return {
    calls,
    inputs: (g?.inputs ?? []).map((i) => i.nullifier).sort(),
    outputs: (g?.outputs ?? []).map((o) => o.commitment).sort(),
    transients: (g?.transients ?? []).map((t) => [t.commitment, t.nullifier].join('/')).sort(),
    deltas: json(g?.deltas),
    fallibleOffers: tx.fallibleOffer?.size ?? 0,
    unshielded: json(intent.guaranteedUnshieldedOffer?.outputs ?? []),
    fallibleUnshielded: intent.fallibleUnshieldedOffer === undefined,
  };
};

const both = async (s: Awaited<ReturnType<typeof setup>>, circuitId: 'deposit' | 'redeem', args: unknown[]) => {
  const now = new Date();
  const ttl = new Date(now.getTime() + 3600_000);
  const mine = await buildContractCall(L, R, s.contract, s.states, {
    circuitId, args, coinPublicKey: s.keys.coinPublicKey, encryptionPublicKey: s.keys.encryptionPublicKey, networkId: 'preprod', ttl, now,
  }, sha256hex);
  const theirs = await createUnprovenCallTxFromInitialStates(
    new NodeZkConfigProvider<'deposit' | 'redeem'>(new URL('.', managed).pathname),
    {
      compiledContract: s.compiledContract,
      circuitId,
      contractAddress: s.address,
      args,
      coinPublicKey: s.keys.coinPublicKey,
      initialContractState: SerializedContractState.fromBytes('v9', s.states.contractState.serialize()),
      initialZswapChainState: SerializedZswapChainState.fromBytes('v9', s.states.zswapChainState.serialize()),
      ledgerParameters: SerializedLedgerParameters.fromBytes('v9', s.states.ledgerParameters.serialize()),
      config: { networkId: 'preprod', ttlSeconds: 3600 },
    } as never,
    s.keys.encryptionPublicKey,
  );
  const priv = (theirs as { private: { unprovenTx: { deserialize(m: object): L.UnprovenTransaction }; newCoins: L.ShieldedCoinInfo[] } }).private;
  return { mine, theirs: priv.unprovenTx.deserialize({ v9: L.Transaction }), theirCoins: priv.newCoins };
};

test('deposit: the same call, mint and transcript as Midnight.js', { skip: !compiled && 'no compiled contract' }, async () => {
  const s = await setup();
  const { mine, theirs, theirCoins } = await both(s, 'deposit', [1_000_000n, new Uint8Array(randomBytes(32))]);
  assert.deepEqual(shape(mine.tx), shape(theirs));
  assert.equal(shape(mine.tx).outputs.length, 1); // the minted coin
  assert.deepEqual(json(mine.newCoins), json(theirCoins));
  assert.match(mine.keyLocation, new RegExp(`^contract:${s.address}/deposit\\?vk=[0-9a-f]{64}$`));
  // The minted coin decrypts with this wallet's keys only.
  assert.equal(new L.ZswapLocalState().apply(s.keys, mine.tx.guaranteedOffer!).coins.size, 1);
});

test('redeem: the same call, transient, burn and NIGHT payout as Midnight.js', { skip: !compiled && 'no compiled contract' }, async () => {
  const s = await setup();
  const coin = { nonce: new Uint8Array(randomBytes(32)), color: s.color, value: 1_000_000n };
  const recipient = { bytes: R.encodeUserAddress(Buffer.from(randomBytes(32)).toString('hex')) };
  const { mine, theirs } = await both(s, 'redeem', [coin, recipient]);
  const a = shape(mine.tx);
  assert.deepEqual(a, shape(theirs));
  assert.equal(a.transients.length, 1);
  assert.equal(a.outputs.length, 1); // the burn
  assert.match(a.unshielded, /1000000n/); // the NIGHT payout to the recipient
  assert.equal(mine.newCoins.length, 0);
});

test('a call that would fail in the contract fails here, before anything is built', { skip: !compiled && 'no compiled contract' }, async () => {
  const s = await setup();
  const coin = { nonce: new Uint8Array(randomBytes(32)), color: s.color, value: 999_000_000n }; // more than the supply
  const recipient = { bytes: R.encodeUserAddress('00'.repeat(32)) };
  await assert.rejects(
    buildContractCall(L, R, s.contract, s.states, {
      circuitId: 'redeem', args: [coin, recipient], coinPublicKey: s.keys.coinPublicKey, encryptionPublicKey: s.keys.encryptionPublicKey,
      networkId: 'preprod', ttl: new Date(Date.now() + 3600_000), now: new Date(),
    }, sha256hex),
    /exceeds/,
  );
});
