// The bridge operator's keys, the lock address, lock keys and encryption to the operator (packages/core/src/bridgeops.ts,
// BRIDGE-DESIGN.md phase B3), offline with throwaway phrases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { buildTransfer, checkTransfer, deriveCardanoAccount, preprodSlotOf, signTransfer, assembleTransfer } from 'cold-crossing/cardano.js';
import { mnemonicToEntropy } from '@scure/bip39';
import {
  MAX_SEALED_PAYLOAD,
  BRIDGE_METADATA_LABEL,
  destinationFromPayload,
  destinationPayload,
  lockMetadata,
  locksInTransaction,
  sealedFromLockMetadata,
  cardanoAssetId,
  operatorCommitmentOf,
  operatorPublic,
  SEALED_LENGTH,
  deriveHotShare,
  deriveOperatorKeys,
  lockKey,
  lockScript,
  openAsOperator,
  sealToOperator,
} from 'cold-crossing/bridgeops.js';

const phrase = () => generateMnemonic(wordlist, 256);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const TX = 'ab'.repeat(32);

test('operator keys: the same phrase gives the same keys; each purpose has its own', () => {
  const p = phrase();
  const a = deriveOperatorKeys(CSL, p);
  const b = deriveOperatorKeys(CSL, p);
  assert.equal(hex(a.mintSecret), hex(b.mintSecret));
  assert.equal(hex(a.encryptionPublicKey), hex(b.encryptionPublicKey));
  assert.equal(a.coldShare.address, b.coldShare.address);
  const all = [a.mintSecret, a.lockSalt, a.encryptionSecret].map(hex);
  assert.equal(new Set(all).size, 3);
  assert.notEqual(hex(deriveOperatorKeys(CSL, phrase()).mintSecret), hex(a.mintSecret));
});

test('the lock address: a script address needing both shares, and never one key twice', () => {
  const cold = deriveOperatorKeys(CSL, phrase()).coldShare;
  const hot = deriveHotShare(CSL, phrase());
  const l = lockScript(CSL, hot.paymentKeyHashHex, cold.paymentKeyHashHex);
  assert.match(l.address, /^addr_test1w[0-9a-z]+$/, 'an enterprise address with a script credential');
  assert.equal(CSL.Address.from_bech32(l.address).payment_cred()?.to_scripthash()?.to_hex(), l.scriptHashHex);
  const signers = CSL.NativeScript.from_hex(l.scriptHex).get_required_signers();
  const need = new Set(Array.from({ length: signers.len() }, (_, i) => signers.get(i).to_hex()));
  assert.deepEqual(need, new Set([hot.paymentKeyHashHex, cold.paymentKeyHashHex]));
  assert.equal(CSL.NativeScript.from_hex(l.scriptHex).as_script_all()?.native_scripts().len(), 2, 'all of them, not any');
  assert.throws(() => lockScript(CSL, cold.paymentKeyHashHex, cold.paymentKeyHashHex), /two different phrases/);
});

test('lock keys: one per lock and salt, and nothing like the transaction id', () => {
  const salt = deriveOperatorKeys(CSL, phrase()).lockSalt;
  const k = hex(lockKey(salt, TX, 0));
  assert.equal(k, hex(lockKey(salt, TX, 0)));
  assert.notEqual(k, hex(lockKey(salt, TX, 1)));
  assert.notEqual(k, hex(lockKey(salt, 'cd'.repeat(32), 0)));
  assert.notEqual(k, hex(lockKey(deriveOperatorKeys(CSL, phrase()).lockSalt, TX, 0)));
  assert.ok(!k.includes(TX.slice(0, 16)));
  assert.throws(() => lockKey(salt, 'xyz', 0), /transaction id and an output index/);
});

test('sealing: every message is 128 bytes, opens only with the operator key, and any change is caught', () => {
  const op = deriveOperatorKeys(CSL, phrase());
  for (const n of [0, 1, 57, 64, MAX_SEALED_PAYLOAD]) {
    const payload = new Uint8Array(n).map((_, i) => i + 1);
    const s = sealToOperator(op.encryptionPublicKey, payload);
    assert.equal(s.length, SEALED_LENGTH);
    assert.deepEqual(openAsOperator(op.encryptionSecret, s), payload);
  }
  const payload = new TextEncoder().encode('a Midnight shielded address (64 bytes) fits here.......');
  const a = sealToOperator(op.encryptionPublicKey, payload);
  const b = sealToOperator(op.encryptionPublicKey, payload);
  assert.notEqual(hex(a), hex(b), 'a fresh key each time: equal messages do not look equal');
  assert.throws(() => openAsOperator(deriveOperatorKeys(CSL, phrase()).encryptionSecret, a), /not for this operator key/);
  const changed = a.slice();
  changed[60] ^= 1;
  assert.throws(() => openAsOperator(op.encryptionSecret, changed), /or it was changed/);
  assert.throws(() => sealToOperator(op.encryptionPublicKey, new Uint8Array(MAX_SEALED_PAYLOAD + 1)), /At most 78 bytes/);
  assert.throws(() => openAsOperator(op.encryptionSecret, a.subarray(1)), /Not a sealed bridge message/);
});

test('what gets sealed fits: a Midnight shielded address (64 bytes) and a Cardano base address (57 bytes)', () => {
  const op = deriveOperatorKeys(CSL, phrase());
  const cardano = CSL.Address.from_bech32(deriveHotShare(CSL, phrase()).address).to_bytes();
  assert.equal(cardano.length, 57);
  assert.deepEqual(openAsOperator(op.encryptionSecret, sealToOperator(op.encryptionPublicKey, cardano)), cardano);
  const shielded = new Uint8Array(64).fill(7);
  assert.deepEqual(openAsOperator(op.encryptionSecret, sealToOperator(op.encryptionPublicKey, shielded)), shielded);
});

test('the operator commitment is exactly what bridge.compact computes (its own pure circuit)', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const compiled = join(root, 'packages/contract/src/managed/bridge/contract/index.js');
  const { pureCircuits } = (await import(compiled)) as { pureCircuits: { operatorCommitment(s: Uint8Array): Uint8Array } };
  const keys = deriveOperatorKeys(CSL, phrase());
  assert.equal(hex(operatorCommitmentOf(keys.mintSecret)), hex(pureCircuits.operatorCommitment(keys.mintSecret)));
  const pub = operatorPublic(keys);
  assert.equal(pub.operatorCommitmentHex, hex(pureCircuits.operatorCommitment(keys.mintSecret)));
  assert.ok(!JSON.stringify(pub).includes(hex(keys.mintSecret)) && !JSON.stringify(pub).includes(hex(keys.encryptionSecret)));
});

test('the Cardano asset id: SHA-256 of the unit; a malformed unit is refused', () => {
  const unit = 'e6'.repeat(28) + '0014df10745553444d';
  assert.equal(cardanoAssetId(unit).length, 32);
  assert.notEqual(hex(cardanoAssetId(unit)), hex(cardanoAssetId('e6'.repeat(28))));
  assert.throws(() => cardanoAssetId('xyz'), /56-hex-digit policy id/);
});

test('a lock: tokens and minimum ADA to the lock address, the sealed destination as metadata; the cold side signs it', () => {
  const user = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist));
  const op = deriveOperatorKeys(CSL, phrase());
  const lock = lockScript(CSL, deriveHotShare(CSL, phrase()).paymentKeyHashHex, op.coldShare.paymentKeyHashHex);
  const unit = 'e6'.repeat(28) + '0014df10745553444d';
  const params = { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310', min_fee_ref_script_cost_per_byte: 15 };
  const coin = (lovelace: string, token?: string) => ({ txHash: randomBytes(32).toString('hex'), index: 0, address: user.address, plain: true,
    amount: [{ unit: 'lovelace', quantity: lovelace }, ...(token ? [{ unit, quantity: token }] : [])] });
  const cpk = randomBytes(32).toString('hex');
  const epk = randomBytes(32).toString('hex');
  const sealed = sealToOperator(op.encryptionPublicKey, destinationPayload(cpk, epk));
  const u = buildTransfer(CSL, {
    params, utxos: [coin('5000000', '1000000000'), coin('9000000000')], from: user.address, to: lock.address,
    assets: [{ unit, quantity: 10_000_000n }], metadata: { label: BRIDGE_METADATA_LABEL, value: lockMetadata(sealed) },
    ttlSlot: preprodSlotOf(new Date(Date.now() + 3600_000)),
  });
  const tx = CSL.Transaction.from_hex(u.txHex);
  const toLock = tx.body().outputs().get(0);
  assert.equal(toLock.address().to_bech32('addr_test'), lock.address);
  assert.equal(toLock.amount().multiasset()?.get_asset(CSL.ScriptHash.from_hex(unit.slice(0, 56)), CSL.AssetName.new(Buffer.from(unit.slice(56), 'hex'))).to_str(), '10000000');
  const minAda = BigInt(toLock.amount().coin().to_str());
  assert.ok(minAda > 1_000_000n && minAda < 2_000_000n, `min ADA ${minAda}`);
  // The metadata comes back as the chain API shows it, and opens to the destination for the operator only.
  const md = JSON.parse(CSL.decode_metadatum_to_json_str(tx.auxiliary_data()!.metadata()!.get(CSL.BigNum.from_str(String(BRIDGE_METADATA_LABEL)))!, CSL.MetadataJsonSchema.NoConversions));
  const back = destinationFromPayload(openAsOperator(op.encryptionSecret, sealedFromLockMetadata(md)));
  assert.deepEqual(back, { coinPublicKeyHex: cpk, encryptionPublicKeyHex: epk });
  // The user's cold side checks and signs it as any transfer; the rest of the token comes back as change.
  const text = checkTransfer(CSL, u, user).lines.join('\n');
  assert.match(text, new RegExp(`To: +${lock.address} .*10000000 e6e6e6e6….tUSDM`));
  assert.match(text, /Change: .*990000000 e6e6e6e6….tUSDM/);
  assert.match(text, /Metadata: label 8545/);
  assembleTransfer(CSL, u, [signTransfer(CSL, u, user)]);
  assert.throws(() => sealedFromLockMetadata({ v: 2, d: [] }), /Not a bridge lock/);
});

test('the relay\'s scan: a valid lock is listed; a wrong size, another token, no metadata, or two outputs are rejected', () => {
  const lockAddress = 'addr_test1wlock';
  const asset = 'e6'.repeat(28) + '0014df10745553444d';
  const cfg = { lockAddress, asset, sizes: ['1000000', '10000000', '100000000'] };
  const op = deriveOperatorKeys(CSL, phrase());
  const meta = [{ label: '8545', json_metadata: lockMetadata(sealToOperator(op.encryptionPublicKey, new Uint8Array(64))) }];
  const tx = { txHash: TX, blockHeight: 10, blockTime: 1_700_000_000 };
  const out = (amount: { unit: string; quantity: string }[], address = lockAddress, output_index = 0) => ({ address, output_index, amount });
  const ok = locksInTransaction(tx, [out([{ unit: 'lovelace', quantity: '1055950' }, { unit: asset, quantity: '10000000' }]), out([{ unit: 'lovelace', quantity: '9' }], 'addr_test1change', 1)], meta, cfg);
  assert.equal(ok.locks.length, 1);
  assert.equal(ok.locks[0]!.size, 1);
  assert.deepEqual(openAsOperator(op.encryptionSecret, Uint8Array.from(Buffer.from(ok.locks[0]!.sealedHex, 'hex'))), new Uint8Array(64));
  const reason = (r: ReturnType<typeof locksInTransaction>) => r.rejected[0]?.reason ?? '';
  assert.match(reason(locksInTransaction(tx, [out([{ unit: asset, quantity: '5000000' }])], meta, cfg)), /not one of the sizes/);
  assert.match(reason(locksInTransaction(tx, [out([{ unit: asset, quantity: '1000000' }, { unit: 'ab'.repeat(28), quantity: '1' }])], meta, cfg)), /other tokens/);
  assert.match(reason(locksInTransaction(tx, [out([{ unit: asset, quantity: '1000000' }])], [], cfg)), /no label 8545/);
  assert.match(reason(locksInTransaction(tx, [out([{ unit: 'lovelace', quantity: '3000000' }])], meta, cfg)), /none of the bridged token/);
  assert.equal(locksInTransaction(tx, [out([{ unit: asset, quantity: '1000000' }]), out([{ unit: asset, quantity: '1000000' }], lockAddress, 1)], meta, cfg).rejected.length, 2);
  assert.deepEqual(locksInTransaction(tx, [out([{ unit: 'lovelace', quantity: '1' }], 'addr_test1other')], meta, cfg), { locks: [], rejected: [] });
});
