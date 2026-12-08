// Spike B0, O1 and O2, offline (no chain, no proof server). Run from the repo root after compiling opmint.compact:
//   (cd spike/bridge-b0 && compact compile +0.36.1 --skip-zk opmint.compact managed/opmint)
//   node spike/bridge-b0/o1-o2.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as L from '@midnightntwrk/ledger-v9';
import { createCircuitContext, createConstructorContext, sampleContractAddress } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import { Contract, ledger, pureCircuits } from './managed/opmint/contract/index.js';

const hex = (b) => Buffer.from(b).toString('hex');
const bytes32 = () => new Uint8Array(randomBytes(32));
const ok = (msg) => console.log(`ok - ${msg}`);

// ---------- deploy ----------
const opSecret = bytes32();
const contract = new Contract({ operatorSecret: ({ privateState }) => [privateState, privateState.secret] });
const address = sampleContractAddress();
const operatorKey = L.ZswapSecretKeys.fromSeed(bytes32()); // the operator's own wallet: who calls mint
const deployed = await contract.initialState(createConstructorContext({ secret: opSecret }, operatorKey.coinPublicKey), pureCircuits.operatorCommitment(opSecret));
let state = deployed.currentContractState.data;

const call = async (secret, ...args) => {
  const context = createCircuitContext({
    circuitId: 'mint',
    contractAddress: address,
    coinPublicKeyOrZswapState: operatorKey.coinPublicKey,
    contractState: state,
    privateState: { secret },
  });
  const out = await contract.impureCircuits.mint(context, ...args);
  state = out.context.callContext.currentQueryContext.state;
  return out.context;
};
const rejects = async (fn, text) => {
  try { await fn(); } catch (e) { assert.match(String(e?.message ?? e), new RegExp(text)); return; }
  assert.fail(`expected a rejection: ${text}`);
};

// ---------- O2: only the operator can mint ----------
const alice = L.ZswapSecretKeys.fromSeed(bytes32()); // the recipient: a third party, not the caller
const bob = L.ZswapSecretKeys.fromSeed(bytes32()); // someone else
const lockKey = bytes32();
const mintSeed = bytes32();
const amount = 100_000_000n;
const recipient = { bytes: Buffer.from(alice.coinPublicKey, 'hex') };

await rejects(() => call(bytes32(), lockKey, amount, recipient, mintSeed), 'Not the operator');
ok('O2: a wrong secret is refused ("Not the operator")');
const mintsBefore = ledger(state).mints;
const ctx = await call(opSecret, lockKey, amount, recipient, mintSeed);
ok('O2: the operator\'s secret, given as a witness, mints');
assert.equal(ledger(state).operator.length, 32);
assert.ok(!hex(ledger(state).operator).includes(hex(opSecret)), 'the secret is not in the public state');
ok('O2: the public state holds the commitment, not the secret');
await rejects(() => call(opSecret, lockKey, amount, recipient, mintSeed), 'Lock already minted');
ok('O2: the same lock cannot be minted twice');

// What the circuit asked the ledger to create, and the private inputs the proof will need.
const outputs = ctx.callContext.currentZswapLocalState.outputs;
assert.equal(outputs.length, 1);
const [o] = outputs;
assert.equal(o.recipient.is_left, true);
assert.equal(hex(o.recipient.left.bytes), alice.coinPublicKey);
ok('O1: the circuit\'s output goes to the third party\'s coin key (not the caller\'s)');

// ---------- O1: does the recipient's wallet find the coin by itself? ----------
const coin = { type: hex(o.coinInfo.color), nonce: hex(o.coinInfo.nonce), value: o.coinInfo.value };
// The commitment depends only on the coin and the coin key; the encryption key only decides who can read the note.
const withNote = L.ZswapOutput.new(coin, 0, alice.coinPublicKey, alice.encryptionPublicKey);
const offer = L.ZswapOffer.fromOutput(withNote, coin.type, coin.value);
const found = (keys) => {
  const s = new L.ZswapLocalState().apply(keys, offer);
  return [...s.coins].filter((c) => c.nonce === coin.nonce && c.value === amount).length + [...s.pendingOutputs.values()].filter(([c]) => c.nonce === coin.nonce).length;
};
assert.ok(found(alice) > 0, 'Alice\'s local state finds the coin');
{
  const s = new L.ZswapLocalState().apply(alice, offer);
  console.log(`   Alice's local state after applying: ${s.coins.size} spendable coin(s), ${s.pendingOutputs.size} pending output(s)`);
}
ok('O1: with the note encrypted to Alice\'s key, Alice\'s wallet finds the minted coin by itself');
assert.equal(found(bob), 0);
ok('O1: Bob\'s wallet does not see it');
const wrongNote = L.ZswapOffer.fromOutput(L.ZswapOutput.new(coin, 0, alice.coinPublicKey, bob.encryptionPublicKey), coin.type, coin.value);
{
  const s = new L.ZswapLocalState().apply(alice, wrongNote);
  assert.equal(s.coins.size + s.pendingOutputs.size, 0);
}
ok('O1: with the note encrypted to another key, Alice\'s wallet does not find it (so the builder must use her encryption key)');
assert.equal(withNote.commitment, L.ZswapOutput.new(coin, 0, alice.coinPublicKey, bob.encryptionPublicKey).commitment);
ok('O1: the commitment is the same whatever the note: the contract\'s transcript is satisfied either way');

// Fallback without a note: Alice recomputes the coin from what she chose (mintSeed) and public data (mints).
console.log(`   coin color ${coin.type.slice(0, 16)}..., nonce ${coin.nonce.slice(0, 16)}..., mints before ${mintsBefore}`);
