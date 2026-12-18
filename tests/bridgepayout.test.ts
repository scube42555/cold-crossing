// The bridge's payout from the 2-of-2 lock address (packages/core/src/bridgepayout.ts, BRIDGE-DESIGN.md phase B4),
// offline with throwaway phrases and made-up coins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveHotShare, deriveOperatorKeys, lockScript, openAsOperator, sealToOperator } from 'cold-crossing/bridgeops.js';
import { type PayoutInput, PAYOUT_METADATA_LABEL, assemblePayout, buildFeeSplit, buildPayout, heldFromReport, payoutWindow, sealedFromPayoutMetadata, signPayout } from 'cold-crossing/bridgepayout.js';
import { deriveCardanoAccount, preprodSlotOf } from 'cold-crossing/cardano.js';

const phrase = () => generateMnemonic(wordlist, 256);
const ASSET = 'e6'.repeat(28) + '0014df10745553444d';
const PARAMS = { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310', min_fee_ref_script_cost_per_byte: 15 };

const setup = () => {
  const op = deriveOperatorKeys(CSL, phrase());
  const hot = deriveHotShare(CSL, phrase());
  const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShare.paymentKeyHashHex);
  const user = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist));
  const coin = (address: string, lovelace: string, token?: string) => ({ txHash: randomBytes(32).toString('hex'), index: 0, address,
    amount: [{ unit: 'lovelace', quantity: lovelace }, ...(token ? [{ unit: ASSET, quantity: token }] : [])] });
  const input: PayoutInput = {
    kind: 'bridge-payout-input', version: 1, contractAddress: 'f6'.repeat(32), lockAddress: lock.address, lockScriptHex: lock.scriptHex, asset: ASSET,
    feeAddress: hot.address, params: PARAMS, tipSlot: preprodSlotOf(new Date()),
    lockUtxos: [coin(lock.address, '1055950', '1000000'), coin(lock.address, '1150000', '10000000')],
    feeUtxos: [coin(hot.address, '20000000')], payouts: [],
  };
  return { op, hot, lock, user, input };
};
const ttl = () => preprodSlotOf(new Date(Date.now() + 3600_000));

test('a payout: tokens and minimum ADA to the destination, leftover tokens back to the lock, fees from the fee wallet; both shares sign', () => {
  const { op, hot, lock, user, input } = setup();
  const burnId = randomBytes(32);
  const p = buildPayout(CSL, input, { amount: 1_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, burnId), ttlSlot: ttl() });
  const tx = CSL.Transaction.from_hex(p.txHex);
  const outs = tx.body().outputs();
  const byAddr = new Map<string, CSL.TransactionOutput>();
  for (let i = 0; i < outs.len(); i++) byAddr.set(outs.get(i).address().to_bech32('addr_test'), outs.get(i));
  const tokenAt = (a: string) => byAddr.get(a)?.amount().multiasset()?.get_asset(CSL.ScriptHash.from_hex(ASSET.slice(0, 56)), CSL.AssetName.new(Buffer.from(ASSET.slice(56), 'hex')))?.to_str();
  assert.equal(tokenAt(user.address), '1000000');
  // Largest first: the 10-token coin is spent, so 9 come back to the lock.
  assert.equal(tokenAt(lock.address), '9000000');
  assert.ok(byAddr.has(hot.address), 'ADA change goes to the fee wallet');
  assert.equal(outs.len(), 3);
  // The burn id, sealed, opens for the operator only.
  const md = JSON.parse(CSL.decode_metadatum_to_json_str(tx.auxiliary_data()!.metadata()!.get(CSL.BigNum.from_str(String(PAYOUT_METADATA_LABEL)))!, CSL.MetadataJsonSchema.NoConversions));
  assert.deepEqual(Buffer.from(openAsOperator(op.encryptionSecret, sealedFromPayoutMetadata(md))), burnId);
  // Signatures: the cold share alone is refused; with the hot share it assembles, and the fee covers the real size.
  const cold = signPayout(CSL, p.txHex, op.coldShare.paymentKey);
  assert.throws(() => assemblePayout(CSL, p.txHex, [cold]), /both shares must sign/);
  const { signedHex, txHashHex } = assemblePayout(CSL, p.txHex, [cold, signPayout(CSL, p.txHex, hot.paymentKey)]);
  assert.equal(txHashHex, p.bodyHashHex);
  const signed = CSL.Transaction.from_hex(signedHex);
  assert.equal(signed.witness_set().vkeys()?.len(), 2);
  assert.equal(signed.witness_set().native_scripts()?.len(), 1);
  const minFee = BigInt(CSL.min_fee(signed, CSL.LinearFee.new(CSL.BigNum.from_str('44'), CSL.BigNum.from_str('155381'))).to_str());
  assert.ok(minFee <= BigInt(signed.body().fee().to_str()), `fee ${signed.body().fee().to_str()} covers ${minFee}`);
  assert.match(p.lines.join('\n'), /Pay to: +addr_test1.*1000000 e6e6e6e6….tUSDM/);
});

test('a payout is refused without enough tokens at the lock, without fee coins, or with a stranger\'s signature', () => {
  const { op, user, input } = setup();
  const sealed = sealToOperator(op.encryptionPublicKey, randomBytes(32));
  assert.throws(() => buildPayout(CSL, input, { amount: 100_000_000n, destination: user.address, sealedBurnId: sealed, ttlSlot: ttl() }), /holds 11000000 of the token, less than/);
  assert.throws(() => buildPayout(CSL, { ...input, feeUtxos: [] }, { amount: 1_000_000n, destination: user.address, sealedBurnId: sealed, ttlSlot: ttl() }), /fund it first/);
  const p = buildPayout(CSL, input, { amount: 1_000_000n, destination: user.address, sealedBurnId: sealed, ttlSlot: ttl() });
  const stranger = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist));
  assert.throws(() => assemblePayout(CSL, p.txHex, [signPayout(CSL, p.txHex, op.coldShare.paymentKey), signPayout(CSL, p.txHex, stranger.paymentKey)]), /both shares must sign/);
  assert.throws(() => sealedFromPayoutMetadata({ v: 1, d: [] }), /Not a bridge payout/);
});

test('payouts held for later (G8): each opens at its own slot and spends its own lock coin and fee coin', () => {
  const { op, hot, lock, user, input } = setup();
  const one = (q: string) => ({ txHash: randomBytes(32).toString('hex'), index: 0, address: lock.address, amount: [{ unit: 'lovelace', quantity: '1055950' }, { unit: ASSET, quantity: q }] });
  const fee = () => ({ txHash: randomBytes(32).toString('hex'), index: 0, address: hot.address, amount: [{ unit: 'lovelace', quantity: '3000000' }] });
  const held: PayoutInput = { ...input, lockUtxos: [one('1000000'), one('1000000')], feeUtxos: [fee(), fee()] };
  const reserved = new Set<string>();
  const now = preprodSlotOf(new Date());
  const made = [3600, 7200].map((delay) => {
    const p = buildPayout(CSL, held, {
      amount: 1_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)),
      validFromSlot: now + delay, ttlSlot: now + delay + 7200, reserved,
    });
    for (const c of p.spent) reserved.add(c);
    return { p, delay };
  });
  for (const { p, delay } of made) {
    assert.deepEqual(payoutWindow(CSL, p.txHex), { fromSlot: now + delay, ttlSlot: now + delay + 7200 });
    assert.equal(p.spent.length, 2, 'one lock coin and one fee coin');
    assert.match(p.lines.join('\n'), /Opens: +slot \d+, .*refuses it before then/);
    // Still both shares, and only both.
    assemblePayout(CSL, p.txHex, [signPayout(CSL, p.txHex, op.coldShare.paymentKey), signPayout(CSL, p.txHex, hot.paymentKey)]);
  }
  assert.equal(reserved.size, 4, 'no coin is spent by both');
  // A third finds no coin left, and says what to do.
  const third = { amount: 1_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: now + 9000, reserved };
  assert.throws(() => buildPayout(CSL, held, third), /not spent by the other payouts signed here/);
  assert.throws(() => buildPayout(CSL, { ...held, lockUtxos: [...held.lockUtxos, one('1000000')] }, third), /split it into more coins first/);
  // A window that closes before it opens is refused; a payout without one is valid from now, as before.
  assert.throws(() => buildPayout(CSL, held, { ...third, reserved: undefined, validFromSlot: now + 9000 }), /must open before it closes/);
  assert.equal(payoutWindow(CSL, buildPayout(CSL, input, { amount: 1_000_000n, destination: user.address, sealedBurnId: third.sealedBurnId, ttlSlot: ttl() }).txHex).fromSlot, undefined);
});

test('the fee wallet split pays only back to the fee wallet, in coins of the size asked for, signed by the hot share alone', () => {
  const { hot, input } = setup();
  const s = buildFeeSplit(CSL, { params: input.params, feeAddress: hot.address, feeUtxos: input.feeUtxos, count: 4, each: 3_000_000n, ttlSlot: ttl() });
  const body = CSL.Transaction.from_hex(s.txHex).body();
  assert.equal(body.outputs().len(), 5);
  for (let i = 0; i < 5; i++) assert.equal(body.outputs().get(i).address().to_bech32('addr_test'), hot.address);
  for (let i = 0; i < 4; i++) assert.equal(body.outputs().get(i).amount().coin().to_str(), '3000000');
  assert.equal(BigInt(body.outputs().get(4).amount().coin().to_str()) + s.fee + 12_000_000n, s.spent);
  assemblePayout(CSL, s.txHex, [signPayout(CSL, s.txHex, hot.paymentKey)]);
  assert.throws(() => buildFeeSplit(CSL, { params: input.params, feeAddress: hot.address, feeUtxos: input.feeUtxos, count: 7, each: 3_000_000n, ttlSlot: ttl() }), /not enough for 7 coin/);
  assert.throws(() => buildFeeSplit(CSL, { params: input.params, feeAddress: hot.address, feeUtxos: input.feeUtxos, count: 2, each: 1_000_000n, ttlSlot: ttl() }), /at least 2 ADA/);
});

test("the hot side's report of held payouts counts only what this cold share signed, read from the transaction", () => {
  const { op, hot, lock, user, input } = setup();
  const now = preprodSlotOf(new Date());
  const burnId = randomBytes(32);
  const p = buildPayout(CSL, input, { amount: 1_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, burnId),
    validFromSlot: now + 600, ttlSlot: now + 4200, reserved: new Set() });
  const mine = signPayout(CSL, p.txHex, op.coldShare.paymentKey);
  const check = (report: { txHex: string; coldWitnessHex: string }[]) => heldFromReport(CSL, report, {
    coldKeyHashHex: op.coldShare.paymentKeyHashHex, lockAddress: lock.address, asset: ASSET, openBurnId: (s) => openAsOperator(op.encryptionSecret, s) });
  const ok = check([{ txHex: p.txHex, coldWitnessHex: mine }]);
  assert.deepEqual(ok.refused, []);
  // The body keeps its inputs sorted, the builder's list is in the order it chose them: the same coins either way.
  assert.deepEqual(ok.held.map((h) => ({ ...h, spent: [...h.spent].sort() })),
    [{ burn: burnId.toString('hex'), txHash: p.bodyHashHex, amount: '1000000', fromSlot: now + 600, ttlSlot: now + 4200, spent: [...p.spent].sort() }]);
  // Refused, never counted: the hot share's own signature, a cold signature over another transaction, no window.
  const other = buildPayout(CSL, input, { amount: 1_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: now + 4200 });
  const bad = check([
    { txHex: p.txHex, coldWitnessHex: signPayout(CSL, p.txHex, hot.paymentKey) },
    { txHex: p.txHex, coldWitnessHex: signPayout(CSL, other.txHex, op.coldShare.paymentKey) },
    { txHex: other.txHex, coldWitnessHex: signPayout(CSL, other.txHex, op.coldShare.paymentKey) },
    { txHex: 'zz', coldWitnessHex: mine },
  ]);
  assert.equal(bad.held.length, 0);
  assert.equal(bad.refused.length, 4);
  assert.match(bad.refused.join('\n'), /not signed by this cold share[\s\S]*not signed by this cold share[\s\S]*no window/);
  // Another operator cannot open the burn id: refused too.
  const stranger = deriveOperatorKeys(CSL, phrase());
  assert.equal(heldFromReport(CSL, [{ txHex: p.txHex, coldWitnessHex: mine }], { coldKeyHashHex: op.coldShare.paymentKeyHashHex, lockAddress: lock.address,
    asset: ASSET, openBurnId: (s) => openAsOperator(stranger.encryptionSecret, s) }).held.length, 0);
});
