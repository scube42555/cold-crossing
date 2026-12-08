// The bridge's payout from the 2-of-2 lock address (packages/core/src/bridgepayout.ts, BRIDGE-DESIGN.md phase B4),
// offline with throwaway phrases and made-up coins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveHotShare, deriveOperatorKeys, lockScript, openAsOperator, sealToOperator } from 'cold-crossing/bridgeops.js';
import { type PayoutInput, PAYOUT_METADATA_LABEL, assemblePayout, buildPayout, sealedFromPayoutMetadata, signPayout } from 'cold-crossing/bridgepayout.js';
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
