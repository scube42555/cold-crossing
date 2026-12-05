// The bridge operator's keys, the lock address, lock keys and encryption to the operator (packages/core/src/bridgeops.ts,
// BRIDGE-DESIGN.md phase B3), offline with throwaway phrases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_SEALED_PAYLOAD,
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
