// Byron-era (legacy, Base58) Cardano addresses as a bridge payout's destination (2026-12-19): read, checked, sealed and
// paid, and always shown in Base58. CSL would also turn a Byron address into a made-up addr1s... Bech32 string, which is
// why every address shown or compared goes through addressText. The addresses are made up here (a Daedalus-style one with
// the same layout as a real Ddz..., an Icarus Ae2..., a test-network one and a script one); CSL and tools/addresses.py
// both accept them. Offline, throwaway phrases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { MAX_SEALED_PAYLOAD, deriveHotShare, deriveOperatorKeys, lockScript, openAsOperator, sealToOperator } from 'cold-crossing/bridgeops.js';
import { type PayoutInput, buildPayout, heldFromReport, signPayout } from 'cold-crossing/bridgepayout.js';
import { addressFromText, addressText, deriveCardanoAccount, isByronAddress, payableAddress, preprodSlotOf } from 'cold-crossing/cardano.js';

const DDZ = 'DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZCZ2Ungk'; // mainnet, 76 bytes like the real one
const AE2 = 'Ae2tdPwUPEZ1pHN4KoLM8WJQxEDuZh3ivxbVCpDaWJRTB2aGpZxbbrQKmWf'; // mainnet, Icarus
const DDZ_TEST = 'KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU'; // protocol magic 1: a test network
const DDZ_SCRIPT = 'DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZhTTD2ki'; // mainnet, a script address
const phrase = () => generateMnemonic(wordlist, 256);

test('a Byron address is read from Base58 and shown in Base58, never as a made-up Bech32 string', () => {
  for (const t of [DDZ, AE2, DDZ_TEST]) {
    const a = addressFromText(CSL, t);
    assert.equal(isByronAddress(CSL, a), true);
    assert.equal(addressText(CSL, a, 'addr'), t);
    assert.equal(addressText(CSL, CSL.Address.from_bytes(a.to_bytes()), 'addr'), t, 'from its raw bytes too (as a burn seals it)');
    assert.match(a.to_bech32('addr'), /^addr1s/, 'what CSL would show without addressText');
  }
  const shelley = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist), true).address;
  assert.equal(addressText(CSL, addressFromText(CSL, shelley), 'addr'), shelley);
  assert.equal(isByronAddress(CSL, addressFromText(CSL, shelley)), false);
  assert.throws(() => addressFromText(CSL, DDZ.slice(0, -1) + (DDZ.endsWith('2') ? '3' : '2')), 'a changed character fails the CRC32');
});

test('a payout destination: a wallet address of the bridge network, Shelley or Byron; script addresses refused', () => {
  assert.equal(addressText(CSL, payableAddress(CSL, DDZ, 'mainnet'), 'addr'), DDZ);
  assert.equal(addressText(CSL, payableAddress(CSL, AE2, 'mainnet'), 'addr'), AE2);
  assert.equal(addressText(CSL, payableAddress(CSL, DDZ_TEST, 'preprod'), 'addr_test'), DDZ_TEST);
  assert.throws(() => payableAddress(CSL, DDZ, 'preprod'), /not a Cardano preprod address/i);
  assert.throws(() => payableAddress(CSL, DDZ_TEST, 'mainnet'), /not a Cardano MAINNET address/);
  assert.throws(() => payableAddress(CSL, DDZ_SCRIPT, 'mainnet'), /Byron script or redeem address/);
  const lock = lockScript(CSL, deriveHotShare(CSL, phrase(), 0, 'mainnet').paymentKeyHashHex, 'ab'.repeat(28), 'mainnet');
  assert.throws(() => payableAddress(CSL, lock.address, 'mainnet'), /not a key address/);
});

test("a Byron destination fits the seal (at most MAX_SEALED_PAYLOAD bytes) and opens back to the same text", () => {
  const op = deriveOperatorKeys(CSL, phrase(), 0, 'mainnet');
  const bytes = payableAddress(CSL, DDZ, 'mainnet').to_bytes();
  assert.equal(bytes.length, 76);
  assert.ok(bytes.length <= MAX_SEALED_PAYLOAD);
  const opened = openAsOperator(op.encryptionSecret, sealToOperator(op.encryptionPublicKey, bytes));
  assert.equal(addressText(CSL, CSL.Address.from_bytes(opened), 'addr'), DDZ);
});

test('an ADA payout to a Byron address: the size to it, shown in Base58, and counted in the hot report', () => {
  const op = deriveOperatorKeys(CSL, phrase());
  const hot = deriveHotShare(CSL, phrase());
  const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShare.paymentKeyHashHex);
  const coin = (address: string, lovelace: string) => ({ txHash: randomBytes(32).toString('hex'), index: 0, address, amount: [{ unit: 'lovelace', quantity: lovelace }] });
  const input: PayoutInput = {
    kind: 'bridge-payout-input', version: 1, contractAddress: 'f6'.repeat(32), lockAddress: lock.address, lockScriptHex: lock.scriptHex, asset: 'lovelace',
    feeAddress: hot.address, params: { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310', min_fee_ref_script_cost_per_byte: 15 },
    tipSlot: preprodSlotOf(new Date()), lockUtxos: [coin(lock.address, '5000000')], feeUtxos: [coin(hot.address, '10000000')], payouts: [],
  };
  const p = buildPayout(CSL, input, { amount: 5_000_000n, destination: DDZ_TEST, sealedBurnId: sealToOperator(op.encryptionPublicKey, randomBytes(32)),
    validFromSlot: input.tipSlot + 600, ttlSlot: input.tipSlot + 4200, reserved: new Set() });
  const outs = CSL.Transaction.from_hex(p.txHex).body().outputs();
  const paid = [...Array(outs.len()).keys()].map((i) => outs.get(i)).find((o) => isByronAddress(CSL, o.address()));
  assert.ok(paid, 'an output to the Byron address');
  assert.equal(addressText(CSL, paid!.address(), 'addr_test'), DDZ_TEST);
  assert.equal(paid!.amount().coin().to_str(), '5000000', 'exactly the size');
  assert.ok(p.lines.some((l) => l.startsWith('Pay to:') && l.includes(DDZ_TEST)), p.lines.join('\n'));
  assert.ok(!p.lines.some((l) => l.includes('addr_test1s') || l.startsWith('OTHER')), p.lines.join('\n'));
  const report = [{ txHex: p.txHex, coldWitnessHex: signPayout(CSL, p.txHex, op.coldShare.paymentKey) }];
  const r = heldFromReport(CSL, report, { coldKeyHashHex: op.coldShare.paymentKeyHashHex, lockAddress: lock.address, asset: 'lovelace',
    openBurnId: (s: Uint8Array) => s.slice(0, 32), feeAddress: hot.address });
  assert.deepEqual(r.refused, []);
  assert.equal(r.held[0]!.amount, '5000000');
});
