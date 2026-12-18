// An ADA bridge (packages/core/src/bridgeunit.ts): ADA itself is the bridged unit, so the amount, the minimums and the
// fees are all lovelace. Offline, with throwaway phrases and made-up coins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  BRIDGE_METADATA_LABEL, cardanoAssetId, checkSizes, deriveHotShare, deriveOperatorKeys, lockMetadata, lockScript, locksInTransaction,
  registrationFromMetadata, registrationMetadata, sealToOperator,
} from 'cold-crossing/bridgeops.js';
import { type PayoutInput, assemblePayout, buildPayout, heldFromReport, signPayout } from 'cold-crossing/bridgepayout.js';
import { booksLines } from 'cold-crossing/bridgesettle.js';
import { ADA_SIZES, bridgedIn, isAda, onlyBridged, sizeLabels, unitName, unitsText } from 'cold-crossing/bridgeunit.js';
import { checkTransfer, deriveCardanoAccount, buildTransfer, preprodSlotOf } from 'cold-crossing/cardano.js';

const ADA = 'lovelace';
const TOKEN = 'e6'.repeat(28) + '0014df10745553444d';
const phrase = () => generateMnemonic(wordlist, 256);
const PARAMS = { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310', min_fee_ref_script_cost_per_byte: 15 };
const hash = () => randomBytes(32).toString('hex');
const ttl = () => preprodSlotOf(new Date(Date.now() + 3600_000));

test('the unit: names, sizes in whole units, what an output holds', () => {
  assert.equal(isAda(ADA), true);
  assert.equal(unitName(ADA), 'ADA');
  assert.equal(unitName(TOKEN), 'tUSDM', "a token's name, its CIP-68 label left off");
  assert.equal(unitsText(5_000_000n, ADA), '5 ADA');
  assert.equal(unitsText(2_500_000n, ADA), '2.5 ADA');
  assert.deepEqual(sizeLabels(ADA_SIZES), ['5', '50', '500']);
  assert.deepEqual(sizeLabels(['1000000', '10000000', '100000000']), ['1', '10', '100'], 'the token bridge keeps its names');
  const plain = [{ unit: ADA, quantity: '5000000' }];
  const withToken = [{ unit: ADA, quantity: '5000000' }, { unit: TOKEN, quantity: '1' }];
  assert.equal(bridgedIn(plain, ADA), 5_000_000n);
  assert.equal(onlyBridged(plain, ADA), true);
  assert.equal(onlyBridged(withToken, ADA), false, 'a token beside the ADA is not a lock coin of an ADA bridge');
  assert.equal(onlyBridged(withToken, TOKEN), true);
});

test("ADA's asset id is SHA-256 of no bytes, and the sizes must clear a coin's minimum ADA", () => {
  assert.deepEqual(Buffer.from(cardanoAssetId(ADA)), Buffer.from(sha256(new Uint8Array(0))));
  assert.notDeepEqual(Buffer.from(cardanoAssetId(ADA)), Buffer.from(cardanoAssetId(TOKEN)));
  assert.deepEqual(checkSizes([...ADA_SIZES], ADA), [...ADA_SIZES]);
  assert.throws(() => checkSizes(['1000000', '50000000', '500000000'], ADA), /at least 2000000 lovelace/);
  assert.deepEqual(checkSizes(['1000000', '10000000', '100000000'], TOKEN), ['1000000', '10000000', '100000000'], 'a token has no such floor');
  assert.throws(() => checkSizes(['5000000', '5000000', '500000000'], ADA), /must differ/);
  // A registration round-trips with "lovelace" as its asset.
  const r = { bridgeIndex: 1, lockScriptHashHex: 'ab'.repeat(28), asset: ADA, sizes: [...ADA_SIZES], midnightNetwork: 'preview' as const, contractAddress: 'cd'.repeat(32), tokenColorHex: 'ef'.repeat(32) };
  assert.deepEqual(registrationFromMetadata(registrationMetadata(r)), r);
});

test('an ADA lock: exactly one size in ADA alone, with the sealed destination; anything else is rejected', () => {
  const lockAddress = 'addr_test1wpp6egxzv0fjguc2eycaefucxcncxv7l3zzpx39p4cte9askd4wkn';
  const op = deriveOperatorKeys(CSL, phrase());
  const meta = [{ label: String(BRIDGE_METADATA_LABEL), json_metadata: lockMetadata(sealToOperator(op.encryptionPublicKey, randomBytes(64))) }];
  const cfg = { lockAddress, asset: ADA, sizes: [...ADA_SIZES] };
  const tx = (amount: { unit: string; quantity: string }[]) => locksInTransaction({ txHash: hash(), blockHeight: 1, blockTime: 1 },
    [{ address: lockAddress, output_index: 0, amount }, { address: 'addr_test1other', output_index: 1, amount: [{ unit: ADA, quantity: '99000000' }] }], meta, cfg);
  const ok = tx([{ unit: ADA, quantity: '50000000' }]);
  assert.equal(ok.locks.length, 1);
  assert.equal(ok.locks[0]!.quantity, '50000000');
  assert.equal(ok.locks[0]!.size, 1);
  assert.match(tx([{ unit: ADA, quantity: '50000001' }]).rejected[0]!.reason, /not one of the sizes/);
  assert.match(tx([{ unit: ADA, quantity: '50000000' }, { unit: TOKEN, quantity: '1' }]).rejected[0]!.reason, /token beside the ADA/);
});

const setup = () => {
  const op = deriveOperatorKeys(CSL, phrase());
  const hot = deriveHotShare(CSL, phrase());
  const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShare.paymentKeyHashHex);
  const user = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist));
  const coin = (address: string, lovelace: string) => ({ txHash: hash(), index: 0, address, amount: [{ unit: ADA, quantity: lovelace }] });
  const input: PayoutInput = {
    kind: 'bridge-payout-input', version: 1, contractAddress: 'f6'.repeat(32), lockAddress: lock.address, lockScriptHex: lock.scriptHex, asset: ADA,
    feeAddress: hot.address, params: PARAMS, tipSlot: preprodSlotOf(new Date()),
    lockUtxos: [coin(lock.address, '50000000'), coin(lock.address, '5000000'), coin(lock.address, '500000000')],
    feeUtxos: [coin(hot.address, '20000000')], payouts: [],
  };
  return { op, hot, lock, user, input };
};
const outputsOf = (txHex: string) => {
  const outs = CSL.Transaction.from_hex(txHex).body().outputs();
  const m = new Map<string, { lovelace: bigint; tokens: boolean }>();
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    m.set(o.address().to_bech32('addr_test'), { lovelace: BigInt(o.amount().coin().to_str()), tokens: !!o.amount().multiasset()?.len() });
  }
  return m;
};

test('an ADA payout: exactly the size to the destination from a lock coin of that size, nothing back to the lock, the fee from the fee wallet', () => {
  const { op, hot, lock, user, input } = setup();
  const p = buildPayout(CSL, input, { amount: 50_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: ttl() });
  const outs = outputsOf(p.txHex);
  assert.equal(outs.get(user.address)?.lovelace, 50_000_000n, 'exactly the size: the lock coins pay no fee and no minimum');
  assert.equal(outs.has(lock.address), false, 'the 50 ADA coin is taken whole: nothing back to the lock');
  assert.equal(outs.size, 2);
  // What leaves the lock address is exactly what is paid: the spent lock coin is the 50 ADA one.
  const lockSpent = p.spent.filter((c) => input.lockUtxos.some((u) => `${u.txHash}#${u.index}` === c));
  assert.deepEqual(lockSpent, [`${input.lockUtxos[0]!.txHash}#0`]);
  // The fee wallet pays the fee and keeps its change: in 20 ADA, out 20 ADA less the fee.
  const fee = BigInt(CSL.Transaction.from_hex(p.txHex).body().fee().to_str());
  assert.equal(outs.get(hot.address)?.lovelace, 20_000_000n - fee);
  assert.ok(p.lines.some((l) => l.includes('50 ADA')), p.lines.join('\n'));
  const { txHashHex } = assemblePayout(CSL, p.txHex, [signPayout(CSL, p.txHex, op.coldShare.paymentKey), signPayout(CSL, p.txHex, hot.paymentKey)]);
  assert.equal(txHashHex, p.bodyHashHex);
});

test('an ADA payout with no coin of exactly the size: the leftover goes back to the lock in ADA alone; too little is refused', () => {
  const { op, lock, user, input } = setup();
  input.lockUtxos = input.lockUtxos.filter((u) => u.amount[0]!.quantity === '500000000');
  const p = buildPayout(CSL, input, { amount: 50_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: ttl() });
  const outs = outputsOf(p.txHex);
  assert.equal(outs.get(user.address)?.lovelace, 50_000_000n);
  assert.deepEqual(outs.get(lock.address), { lovelace: 450_000_000n, tokens: false }, 'the rest of the 500 ADA coin, nothing more');
  assert.throws(() => buildPayout(CSL, input, { amount: 600_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: ttl() }),
    /holds 500 ADA, less than the 600 ADA to pay/);
  // A lock coin holding a token is not taken by an ADA bridge.
  input.lockUtxos = [{ txHash: hash(), index: 0, address: lock.address, amount: [{ unit: ADA, quantity: '50000000' }, { unit: TOKEN, quantity: '1' }] }];
  assert.throws(() => buildPayout(CSL, input, { amount: 50_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)), ttlSlot: ttl() }), /holds 0 ADA/);
});

test("the hot report of an ADA payout counts the payment, not the fee wallet's change", () => {
  const { op, user, input, lock } = setup();
  const p = buildPayout(CSL, input, { amount: 5_000_000n, destination: user.address, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)),
    validFromSlot: input.tipSlot + 600, ttlSlot: input.tipSlot + 4200, reserved: new Set() });
  const report = [{ txHex: p.txHex, coldWitnessHex: signPayout(CSL, p.txHex, op.coldShare.paymentKey) }];
  const opts = { coldKeyHashHex: op.coldShare.paymentKeyHashHex, lockAddress: lock.address, asset: ADA, openBurnId: (s: Uint8Array) => s.slice(0, 32) };
  // openBurnId is not what is tested here; any 32 bytes do.
  const r = heldFromReport(CSL, report, { ...opts, feeAddress: input.feeAddress });
  assert.deepEqual(r.refused, []);
  assert.equal(r.held[0]!.amount, '5000000', 'the 5 ADA paid; the fee change is not counted');
  assert.match(heldFromReport(CSL, report, opts).refused[0]!, /needs the fee wallet/);
});

test('the books name the unit: ADA for an ADA bridge', () => {
  const lines = booksLines({ held: 55_000_000n, outstanding: 50_000_000n, pendingMints: 5_000_000n, pendingPayouts: 0n }, unitName(ADA));
  assert.match(lines[0]!, /held on Cardano 55 ADA = outstanding 50 ADA \+ pending mints 5 ADA/);
  assert.equal(lines[1]!.trim(), 'balanced.');
});

test("an ADA lock as cardano-sign checks it: exactly the size in ADA alone to the lock address, with the seal", () => {
  const user = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist));
  const op = deriveOperatorKeys(CSL, phrase());
  const hot = deriveHotShare(CSL, phrase());
  const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShare.paymentKeyHashHex);
  const sealed = sealToOperator(op.encryptionPublicKey, randomBytes(64));
  const metadata = { label: BRIDGE_METADATA_LABEL, value: lockMetadata(sealed) };
  const utxos = [{ txHash: hash(), index: 0, address: user.address, amount: [{ unit: ADA, quantity: '100000000' }], plain: true }];
  const u = buildTransfer(CSL, { params: PARAMS, utxos, from: user.address, to: lock.address, lovelace: 50_000_000n, metadata, ttlSlot: ttl() });
  const checked = checkTransfer(CSL, u, user, new Date(), { to: lock.address, lovelace: 50_000_000n, metadata });
  assert.ok(checked.lines.some((l) => l.startsWith('To:') && l.includes('50.000000 ADA')), checked.lines.join('\n'));
  assert.throws(() => checkTransfer(CSL, u, user, new Date(), { to: lock.address, lovelace: 5_000_000n, metadata }), /not the 5\.000000 ADA asked for/);
  const other = { label: BRIDGE_METADATA_LABEL, value: lockMetadata(sealToOperator(op.encryptionPublicKey, randomBytes(64))) };
  assert.throws(() => checkTransfer(CSL, u, user, new Date(), { to: lock.address, lovelace: 50_000_000n, metadata: other }), /metadata is not the one asked for/);
});
