// Several bridges from one pair of phrases (packages/core/src/bridgeops.ts, "Several bridges"): bridge numbers, bridge 0
// unchanged, the registration that bridge-discover reads, and the pins by bridge number. Throwaway phrases, offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { buildTransfer, deriveCardanoAccount, preprodSlotOf } from 'cold-crossing/cardano.js';
import {
  BRIDGE_SIZES,
  MAX_BRIDGE_INDEX,
  type BridgeRegistration,
  bridgeConfigOf,
  bridgeIndexOf,
  checkBridgeIndex,
  checkOperatorPublic,
  checkOperatorPublicList,
  deriveHotShare,
  deriveOperatorKeys,
  lockScript,
  operatorPublic,
  registrationFromMetadata,
  registrationMetadata,
  registrationProblem,
} from 'cold-crossing/bridgeops.js';
import { bridgePinsFor, pinnedBridgeIndex } from 'cold-crossing/bridgecontracts.js';
import { BRIDGE_PINS } from 'cold-crossing/bridgepins.js';

const phrase = () => generateMnemonic(wordlist, 256);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const te = new TextEncoder();
const ASSET = 'e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c90014df10745553444d';

test('bridge 0 keeps the keys it had before there were several bridges', () => {
  const p = phrase();
  const seed = mnemonicToSeedSync(p, '');
  // The derivation as it was written before bridge numbers existed.
  const old = (purpose: string) => hex(hkdf(sha256, seed, te.encode('cold-crossing bridge operator'), te.encode(`cold-crossing bridge v1: ${purpose}`), 32));
  for (const k of [deriveOperatorKeys(CSL, p), deriveOperatorKeys(CSL, p, 0)]) {
    assert.equal(hex(k.mintSecret), old('mint secret'));
    assert.equal(hex(k.lockSalt), old('lock key salt'));
    assert.equal(hex(k.encryptionSecret), old('x25519 encryption key'));
    assert.equal(k.coldShare.address, deriveCardanoAccount(CSL, mnemonicToEntropy(p, wordlist)).address);
  }
  const h = phrase();
  assert.equal(deriveHotShare(CSL, h, 0).address, deriveCardanoAccount(CSL, mnemonicToEntropy(h, wordlist)).address);
});

test('every bridge number has its own keys, lock address and fee wallet', () => {
  const op = phrase();
  const hp = phrase();
  const seen = { mint: new Set<string>(), salt: new Set<string>(), enc: new Set<string>(), lock: new Set<string>(), fee: new Set<string>() };
  for (const n of [0, 1, 2, 7, MAX_BRIDGE_INDEX]) {
    const k = deriveOperatorKeys(CSL, op, n);
    const hot = deriveHotShare(CSL, hp, n);
    seen.mint.add(hex(k.mintSecret));
    seen.salt.add(hex(k.lockSalt));
    seen.enc.add(hex(k.encryptionSecret));
    seen.lock.add(lockScript(CSL, hot.paymentKeyHashHex, k.coldShare.paymentKeyHashHex).address);
    seen.fee.add(hot.address);
    assert.equal(hex(deriveOperatorKeys(CSL, op, n).mintSecret), hex(k.mintSecret), 'the same number gives the same keys');
  }
  for (const s of Object.values(seen)) assert.equal(s.size, 5);
});

test("a bridge's Cardano shares are the CIP-1852 key of account N', as any wallet derives it", () => {
  const p = phrase();
  const root = CSL.Bip32PrivateKey.from_bip39_entropy(mnemonicToEntropy(p, wordlist), new Uint8Array());
  const h = (n: number) => 0x80000000 + n;
  for (const n of [1, 3]) {
    const key = root.derive(h(1852)).derive(h(1815)).derive(h(n)).derive(0).derive(0);
    const want = key.to_public().to_raw_key().hash().to_hex();
    assert.equal(deriveHotShare(CSL, p, n).paymentKeyHashHex, want);
    assert.equal(deriveOperatorKeys(CSL, p, n).coldShare.paymentKeyHashHex, want);
  }
});

test('bridge numbers: whole numbers from 0 to 999; a file without one is bridge 0', () => {
  for (const bad of [-1, 1.5, MAX_BRIDGE_INDEX + 1, '1', null, NaN]) assert.throws(() => checkBridgeIndex(bad), /bridge number/);
  assert.equal(bridgeIndexOf({}), 0);
  assert.equal(bridgeIndexOf({ bridgeIndex: 4 }), 4);
  assert.throws(() => bridgeIndexOf({ bridgeIndex: '4' }), /bridge number/);
  assert.throws(() => deriveOperatorKeys(CSL, phrase(), -1), /bridge number/);
  assert.throws(() => deriveHotShare(CSL, phrase(), 1000), /bridge number/);
});

test('operator files carry their bridge number; the list for bridge-discover must be consecutive', () => {
  const p = phrase();
  const pubs = [0, 1, 2].map((n) => operatorPublic(deriveOperatorKeys(CSL, p, n), n));
  assert.deepEqual(pubs.map((x) => x.bridgeIndex), [0, 1, 2]);
  const { bridgeIndex: _, ...old } = pubs[0]!;
  assert.equal(checkOperatorPublic(old, 'old file').bridgeIndex, 0, 'a file from before bridge numbers is bridge 0');
  assert.equal(checkOperatorPublicList({ kind: 'bridge-operators', version: 1, operators: pubs }).length, 3);
  assert.throws(() => checkOperatorPublicList({ kind: 'bridge-operators', version: 1, operators: [pubs[0], pubs[2]] }), /not consecutive/);
  assert.throws(() => checkOperatorPublicList({ kind: 'bridge-operators', version: 1, operators: [] }), /Not a bridge-operators file/);
  assert.throws(() => checkOperatorPublicList({ kind: 'bridge-operators', version: 1, operators: [{ ...pubs[0], coldShareKeyHashHex: 'zz' }] }), /Entry 0/);
});

const registration = (n = 3): BridgeRegistration => ({
  bridgeIndex: n,
  lockScriptHashHex: 'ab'.repeat(28),
  asset: ASSET,
  sizes: [...BRIDGE_SIZES],
  midnightNetwork: 'preview',
  contractAddress: 'f6'.repeat(32),
  tokenColorHex: 'af'.repeat(32),
});

test('a registration survives the round trip through metadata, every string within 64 bytes', () => {
  const r = registration();
  const m = registrationMetadata(r);
  const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  assert.ok(strings(m).every((s) => te.encode(s).length <= 64));
  // As the chain API gives it back: the same JSON.
  assert.deepEqual(registrationFromMetadata(JSON.parse(JSON.stringify(m))), r);
  // The longest token unit (a 32-byte asset name) still fits.
  const long = { ...r, asset: 'cd'.repeat(28) + 'ef'.repeat(32) };
  assert.deepEqual(registrationFromMetadata(JSON.parse(JSON.stringify(registrationMetadata(long)))), long);
  // A registration names the Midnight network of its contract: preview, preprod or mainnet.
  for (const net of ['preprod', 'mainnet'] as const) assert.equal(registrationFromMetadata({ ...m, m: net }).midnightNetwork, net);
  for (const bad of [{ ...m, v: 2 }, { ...m, c: 'xyz' }, { ...m, z: ['1', '2'] }, { ...m, m: 'devnet' }, { ...m, n: -1 }, { ...m, a: ['00'] }, null]) {
    assert.throws(() => registrationFromMetadata(bad));
  }
});

test('a registration builds into a Cardano transaction (metadata within the limits)', () => {
  const hot = deriveHotShare(CSL, phrase(), 3);
  const params = { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310' };
  const utxos = [{ txHash: '11'.repeat(32), index: 0, address: hot.address, amount: [{ unit: 'lovelace', quantity: '20000000' }], plain: true }];
  const u = buildTransfer(CSL, { params, utxos, from: hot.address, to: hot.address, lovelace: 1_000_000n, metadata: { label: 8547, value: registrationMetadata(registration()) }, ttlSlot: preprodSlotOf(new Date()) + 600 });
  const md = CSL.Transaction.from_hex(u.txHex).auxiliary_data()?.metadata()?.get(CSL.BigNum.from_str('8547'));
  assert.ok(md, 'label 8547 is in the transaction');
});

test('only a registration sent from the fee wallet, for this bridge and lock, counts', () => {
  const r = registration(3);
  assert.equal(registrationProblem(r, 3, 'ab'.repeat(28), true), undefined);
  assert.match(registrationProblem(r, 3, 'ab'.repeat(28), false)!, /not sent from the fee wallet/);
  assert.match(registrationProblem(r, 4, 'ab'.repeat(28), true)!, /names bridge 3, not 4/);
  assert.match(registrationProblem(r, 3, 'cd'.repeat(28), true)!, /another lock address/);
});

test('a rebuilt config has the shape hot:bridge-config and bridge-deploy write', () => {
  const op = checkOperatorPublic(operatorPublic(deriveOperatorKeys(CSL, phrase(), 2), 2), 'op');
  const hot = deriveHotShare(CSL, phrase(), 2);
  const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShareKeyHashHex);
  const c = bridgeConfigOf(op, hot.paymentKeyHashHex, lock, ASSET, BRIDGE_SIZES, { contractAddress: 'f6'.repeat(32), tokenColorHex: 'af'.repeat(32) });
  assert.equal(c.bridgeIndex, 2);
  assert.equal(c.cardano.lockAddress, lock.address);
  assert.equal(c.midnight.contractAddress, 'f6'.repeat(32));
  assert.equal(c.cardanoAssetIdHex, hex(sha256(Buffer.from(ASSET, 'hex'))));
  assert.deepEqual(Object.keys(c), ['kind', 'version', 'bridgeIndex', 'cardano', 'midnight', 'operator', 'cardanoAssetIdHex', 'sizes']);
});

test('pins by bridge number: each number has its one contract, and the shared file pins', () => {
  const zero = BRIDGE_PINS.bridges.preview!['0']!;
  assert.match(zero, /^[0-9a-f]{64}$/);
  const p = bridgePinsFor('preview', 0);
  assert.deepEqual(p.contracts, { preview: zero });
  assert.equal(p.files, BRIDGE_PINS.files);
  assert.equal(pinnedBridgeIndex('preview', zero), 0);
  assert.equal(pinnedBridgeIndex('preview', '00'.repeat(32)), undefined);
  assert.equal(pinnedBridgeIndex('preprod', zero), undefined);
  assert.throws(() => bridgePinsFor('preview', 998), /No bridge 998 is pinned/);
  assert.throws(() => bridgePinsFor('preview', -1), /bridge number/);
});
