// Cardano transfers for the bridge (packages/core/src/cardano.ts, BRIDGE-DESIGN.md phase B2), offline: keys from a
// phrase, a transfer built from made-up coins and Cardano Preprod's parameters, checked and signed as the cold side does,
// and put together as the hot side does. Every refusal the cold side makes is tried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import {
  type CardanoParams,
  type CardanoUnsigned,
  type CardanoUtxo,
  assembleTransfer,
  assetNameText,
  buildTransfer,
  checkTransfer,
  deriveCardanoAccount,
  messageLines,
  messageMetadata,
  preprodSlotOf,
  signTransfer,
} from 'cold-crossing/cardano.js';

const account = () => deriveCardanoAccount(CSL, mnemonicToEntropy(generateMnemonic(wordlist, 256), wordlist));
// Cardano Preprod's values (epoch parameters, December 2026).
const PARAMS: CardanoParams = {
  min_fee_a: 44,
  min_fee_b: 155381,
  max_tx_size: 16384,
  max_val_size: '5000',
  key_deposit: '2000000',
  pool_deposit: '500000000',
  coins_per_utxo_size: '4310',
  min_fee_ref_script_cost_per_byte: 15,
};
const POLICY = randomBytes(28).toString('hex');
const utxo = (address: string, lovelace: bigint, token = 0n): CardanoUtxo & { plain: boolean } => ({
  txHash: randomBytes(32).toString('hex'),
  index: 0,
  address,
  amount: [{ unit: 'lovelace', quantity: lovelace.toString() }, ...(token ? [{ unit: POLICY + Buffer.from('tUSDM').toString('hex'), quantity: token.toString() }] : [])],
  plain: true,
});
const ttl = () => preprodSlotOf(new Date(Date.now() + 2 * 3600_000));

test('derives the published CIP-1852 test vector address', () => {
  const a = deriveCardanoAccount(CSL, mnemonicToEntropy('test walk nut penalty hip pave soap entry language right filter choice', wordlist));
  assert.equal(a.address, 'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp');
  // and its mainnet address, only for the address book (cold-address-book derive): CIP-19's mainnet base address
  const m = deriveCardanoAccount(CSL, mnemonicToEntropy('test walk nut penalty hip pave soap entry language right filter choice', wordlist), true);
  assert.equal(m.address, 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwqfjkjv7');
  assert.equal(m.paymentKeyHashHex, a.paymentKeyHashHex);
});

// A throwaway phrase and its payment key hashes as cardano-address 4.0.2 gives them (key from-recovery-phrase Shelley,
// --passphrase from-utf8 --from-file, child 1852H/1815H/0H/0/0), made 2026-12-14 for this test only.
const REF_PHRASE = 'breeze occur need plunge empower host bulk warrior patient quarter woman minor bottom history fatal time purchase ankle plastic deer guitar face canoe mandate';
const REF: [string, string][] = [
  ['', 'addr_vkh1u9xg69ryjqv3npnqel35vtnq5vve9c6m9mdren3qqzf5k4awwn8'],
  ['throwaway pass 123', 'addr_vkh1fqlyyu9yvcfzqxd2adrrar6zwx0s20ns0llm38njqqpx68xpvgn'],
  [' sp ace ', 'addr_vkh1zs9tkf0ey9jzcgaqt0z9whqlwpfudm72q2lg6frrvu0wwvdqg39'],
  ['caf\u00e9 \u00fcn\u00ef', 'addr_vkh14n230hmaykcgcty0a9cg388lpg64xw5l5nqvdukpdul7u9k4qtw'],
];

test('a "25th word" passphrase gives the keys cardano-address gives (UTF-8, spaces and accents kept as they are)', () => {
  const entropy = mnemonicToEntropy(REF_PHRASE, wordlist);
  for (const [passphrase, vkh] of REF) {
    const hash = CSL.Ed25519KeyHash.from_hex(deriveCardanoAccount(CSL, entropy, false, 0, passphrase).paymentKeyHashHex);
    assert.equal(hash.to_bech32('addr_vkh'), vkh, `passphrase ${JSON.stringify(passphrase)}`);
  }
  // No passphrase is the default, and it is the same wallet as an empty one.
  assert.equal(deriveCardanoAccount(CSL, entropy).address, deriveCardanoAccount(CSL, entropy, false, 0, '').address);
  // Unicode is not normalized: the decomposed form of the same text is another wallet.
  assert.notEqual(deriveCardanoAccount(CSL, entropy, false, 0, 'caf\u0065\u0301').address, deriveCardanoAccount(CSL, entropy, false, 0, 'caf\u00e9').address);
});

test('a transfer: built, checked, signed and put together; the witness covers the input', () => {
  const me = account();
  const you = account();
  const coins = [utxo(me.address, 9_000_000n), utxo(me.address, 30_000_000n, 500n)];
  const u = buildTransfer(CSL, { params: PARAMS, utxos: coins, from: me.address, to: you.address, lovelace: 5_000_000n, ttlSlot: ttl() });
  assert.equal(u.inputs.length, 1, 'largest first: one coin is enough');
  assert.equal(u.inputs[0]!.amount.length, 2, 'the chosen coin holds the token too');
  const c = checkTransfer(CSL, u, me);
  const text = c.lines.join('\n');
  assert.match(text, new RegExp(`To: +${you.address}  5\\.000000 ADA`));
  assert.match(text, new RegExp(`Change: +${me.address} .*500 [0-9a-f]{8}….tUSDM  \\(back to this wallet\\)`), 'the token comes back as change');
  assert.ok(c.feeLovelace > 150_000n && c.feeLovelace < 250_000n, `fee ${c.feeLovelace}`);
  const w = signTransfer(CSL, u, me);
  assert.equal(w.bodyHashHex, c.bodyHashHex);
  const { signedHex, txHashHex } = assembleTransfer(CSL, u, [w]);
  assert.equal(txHashHex, c.bodyHashHex);
  const signed = CSL.Transaction.from_hex(signedHex);
  assert.equal(signed.witness_set().vkeys()?.len(), 1);
  // The fee covers the transaction as it really is, signed.
  assert.ok(BigInt(CSL.min_fee(signed, CSL.LinearFee.new(CSL.BigNum.from_str('44'), CSL.BigNum.from_str('155381'))).to_str()) <= c.feeLovelace);
});

test('the cold side refuses to sign coins that are not its own', () => {
  const me = account();
  const other = account();
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(other.address, 9_000_000n)], from: other.address, to: me.address, lovelace: 2_000_000n, ttlSlot: ttl() });
  assert.throws(() => checkTransfer(CSL, u, me), /is not at this wallet's address/);
});

test('the cold side refuses inputs other than the ones described, and amounts that do not balance', () => {
  const me = account();
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 9_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: ttl() });
  const swapped: CardanoUnsigned = { ...u, inputs: [{ ...u.inputs[0]!, txHash: randomBytes(32).toString('hex') }] };
  assert.throws(() => checkTransfer(CSL, swapped, me), /inputs are not the ones the file describes/);
  const inflated: CardanoUnsigned = { ...u, inputs: [{ ...u.inputs[0]!, amount: [{ unit: 'lovelace', quantity: '90000000' }] }] };
  assert.throws(() => checkTransfer(CSL, inflated, me), /does not balance for ADA/);
});

test('the cold side refuses a fee over the cap, an already signed transaction, and another network', () => {
  const me = account();
  const u = buildTransfer(CSL, { params: { ...PARAMS, min_fee_b: 3_000_000 }, utxos: [utxo(me.address, 20_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: ttl() });
  assert.throws(() => checkTransfer(CSL, u, me), /fee is .* over the 2\.000000 ADA/);
  const ok = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 20_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: ttl() });
  const signed = { ...ok, txHex: assembleTransfer(CSL, ok, [signTransfer(CSL, ok, me)]).signedHex };
  assert.throws(() => checkTransfer(CSL, signed, me), /already carries witnesses/);
  assert.throws(() => checkTransfer(CSL, { ...ok, network: 'mainnet' as never }, me), /signs only for Cardano preprod/);
});

test('the cold side refuses anything but a plain transfer (a certificate here)', () => {
  const me = account();
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 20_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: ttl() });
  const tx = CSL.Transaction.from_hex(u.txHex);
  const body = tx.body();
  const certs = CSL.Certificates.new();
  certs.add(CSL.Certificate.new_stake_registration(CSL.StakeRegistration.new(CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(me.paymentKeyHashHex)))));
  body.set_certs(certs);
  const withCert = { ...u, txHex: CSL.Transaction.new(body, tx.witness_set()).to_hex() };
  assert.throws(() => checkTransfer(CSL, withCert, me), /has certificates/);
});

test('the cold side flags an expiry already past by its clock', () => {
  const me = account();
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 20_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: preprodSlotOf(new Date(Date.now() - 60_000)) });
  assert.match(checkTransfer(CSL, u, me).lines.join('\n'), /ALREADY PAST/);
});

test('putting together refuses a witness for another transaction, and a missing one', () => {
  const me = account();
  const build = () => buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 20_000_000n)], from: me.address, to: account().address, lovelace: 2_000_000n, ttlSlot: ttl() });
  const a = build();
  const b = build();
  assert.throws(() => assembleTransfer(CSL, a, [signTransfer(CSL, b, me)]), /for another transaction/);
  assert.throws(() => assembleTransfer(CSL, a, []), /No witness for input/);
  const stranger = account();
  const w = signTransfer(CSL, a, stranger);
  assert.throws(() => assembleTransfer(CSL, a, [w]), /No witness for input/);
});

test('token names: plain text, CIP-68 (tUSDM on Cardano preprod), and the rest as hex', () => {
  assert.equal(assetNameText(Buffer.from('tUSDM').toString('hex')), 'tUSDM');
  assert.equal(assetNameText('0014df10745553444d'), 'tUSDM (CIP-68 333, fungible)');
  assert.equal(assetNameText('000de140' + Buffer.from('Pass').toString('hex')), 'Pass (CIP-68 222, NFT)');
  assert.equal(assetNameText(''), '(no name)');
  assert.equal(assetNameText('00ff10'), '00ff10');
  assert.equal(assetNameText('0014df10ff'), '0014df10ff', 'a CIP-68 label with an unprintable rest stays hex');
});

test('an expected payment (the optical ada goal): only that one, in ADA, is signed', () => {
  const me = account();
  const you = account();
  const other = account();
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n, 500n)], from: me.address, to: you.address, lovelace: 5_000_000n, ttlSlot: ttl() });
  checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n });
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: other.address, lovelace: 5_000_000n }), /not the address asked for/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_001n }), /not the 5\.000001 ADA asked for/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: 'addr_test1xyz', lovelace: 5_000_000n }), /not a Cardano address/);
  // Paying only change back to itself is not the payment asked for.
  const self = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: me.address, lovelace: 5_000_000n, ttlSlot: ttl() });
  assert.throws(() => checkTransfer(CSL, self, me, new Date(), { to: you.address, lovelace: 5_000_000n }), /0 outputs other than change/);
});

test('an expected lock (the optical lock goal): the token, its size, the ADA beside it and the metadata', () => {
  const me = account();
  const lock = account();
  const unit = POLICY + Buffer.from('tUSDM').toString('hex');
  const md = (s: string) => ({ label: 8545, value: { v: 1, d: [s.repeat(64)] } });
  const u = buildTransfer(CSL, {
    params: PARAMS, utxos: [utxo(me.address, 30_000_000n, 500n)], from: me.address, to: lock.address,
    assets: [{ unit, quantity: 10n }], metadata: md('a'), ttlSlot: ttl(),
  });
  const want = { to: lock.address, asset: { unit, quantity: 10n }, maxLovelace: 5_000_000n, metadata: md('a') };
  checkTransfer(CSL, u, me, new Date(), want);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { ...want, asset: { unit, quantity: 100n } }), /not 100 of/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { ...want, metadata: md('b') }), /metadata is not the one asked for/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { ...want, maxLovelace: 1_000_000n }), /over the 1\.000000 ADA allowed/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: lock.address, lovelace: 1_000_000n }), /not ADA alone/);
  // A lock with no metadata at all is refused too.
  const bare = buildTransfer(CSL, {
    params: PARAMS, utxos: [utxo(me.address, 30_000_000n, 500n)], from: me.address, to: lock.address, assets: [{ unit, quantity: 10n }], ttlSlot: ttl(),
  });
  assert.throws(() => checkTransfer(CSL, bare, me, new Date(), want), /metadata is not the one asked for/);
});

test('a message (CIP-20, the ada goal\'s --message): lines of at most 64 bytes that join back to the text', () => {
  assert.deepEqual(messageLines('thanks!'), ['thanks!']);
  const long = 'Thanks for the stream last night, the deep dive on native scripts was great. Keep it up!';
  const lines = messageLines(long);
  assert.equal(lines.join(''), long);
  assert.ok(lines.every((l) => Buffer.byteLength(l) <= 64));
  assert.ok(lines[0]!.endsWith(' '), 'broken after a space');
  const wide = '\u2615'.repeat(80); // 3 bytes each, no spaces: never split inside a character
  assert.equal(messageLines(wide).join(''), wide);
  assert.ok(messageLines(wide).every((l) => Buffer.byteLength(l) <= 64));
  assert.equal(messageLines('\u2615'.repeat(341)).length, 17, 'up to 1024 bytes: 21 three-byte characters a line');
  for (const bad of ['', ' x', 'x ', 'a\nb', 'tab\there', 'x\u202ey', 'z\u200bw', 'y'.repeat(1025)]) assert.throws(() => messageLines(bad), /message/, JSON.stringify(bad));
});

test('an expected payment with a message: exactly that message; and without one, no metadata at all', () => {
  const me = account();
  const you = account();
  const build = (metadata?: ReturnType<typeof messageMetadata>) =>
    buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: you.address, lovelace: 5_000_000n, metadata, ttlSlot: ttl() });
  const text = 'Thanks for the stream last night, the deep dive on native scripts was great!';
  const u = build(messageMetadata(text));
  const ok = checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: messageMetadata(text) });
  assert.ok(ok.lines.some((l) => l.startsWith('Message:')), ok.lines.join('\n'));
  assert.equal(ok.lines.filter((l) => /^ {10}"/.test(l)).map((l) => l.trim().slice(1, -1)).join(''), text);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: messageMetadata('other') }), /message is not the one asked for/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n }), /carries metadata, and none was asked for/);
  assert.throws(() => checkTransfer(CSL, build(), me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: messageMetadata(text) }), /message is not the one asked for/);
  // A message under another label is not one.
  const other = build({ label: 675, value: { msg: [text.slice(0, 60)] } });
  assert.throws(() => checkTransfer(CSL, other, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: messageMetadata(text.slice(0, 60)) }), /message is not the one asked for/);
  // Without an expectation (no goal), hidden characters in a hot-built message are shown as ?.
  const sneaky = build({ label: 674, value: { msg: ['pay \u202eevil'] } });
  assert.ok(checkTransfer(CSL, sneaky, me, new Date()).lines.includes('          "pay ?evil"'));
});

test('a Byron-era recipient (the ada goal): built, shown and checked in Base58; a mainnet one is not a preprod recipient', () => {
  const me = account();
  // Made-up Byron wallet addresses (tests/bridgebyron.test.ts): one on a test network, one on mainnet.
  const testByron = 'KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU';
  const mainByron = 'DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZCZ2Ungk';
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: testByron, lovelace: 5_000_000n, metadata: messageMetadata('a tip'), ttlSlot: ttl() });
  const ok = checkTransfer(CSL, u, me, new Date(), { to: testByron, lovelace: 5_000_000n, metadata: messageMetadata('a tip') });
  assert.ok(ok.lines.some((l) => l.startsWith(`To:       ${testByron} `)), ok.lines.join('\n'));
  assert.ok(ok.lines.some((l) => l.startsWith('Change:')), 'the change is still this wallet\'s');
  assert.ok(!ok.lines.some((l) => l.includes('addr_test1s')), 'never a made-up Bech32 form of a Byron address');
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: account().address, lovelace: 5_000_000n, metadata: messageMetadata('a tip') }), /not the address asked for/);
  assert.throws(() => buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: mainByron, lovelace: 5_000_000n, ttlSlot: ttl() }), /not a Cardano Preprod address/i);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: mainByron, lovelace: 5_000_000n }), /not a Cardano Preprod address/i);
});

test('an expected encrypted message (the ada goal\'s --encrypt): exactly that ciphertext, shown only as encrypted', async () => {
  const { encryptMessage } = await import('cold-crossing/cip83.js');
  const { encryptedMessageMetadata } = await import('cold-crossing/cardano.js');
  const me = account();
  const you = account();
  const b64 = encryptMessage(messageLines('for your eyes only'), 'throwaway-one');
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: you.address, lovelace: 5_000_000n, metadata: encryptedMessageMetadata(b64), ttlSlot: ttl() });
  const ok = checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: encryptedMessageMetadata(b64) });
  assert.ok(ok.lines.some((l) => l.includes('encrypted, CIP-83 "basic"')), ok.lines.join('\n'));
  assert.ok(!ok.lines.some((l) => l.includes(b64.slice(0, 20))), 'the ciphertext is not shown as if it were text');
  const other = encryptMessage(messageLines('for your eyes only'), 'throwaway-one');
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: encryptedMessageMetadata(other) }), /message is not the one asked for/);
  assert.throws(() => checkTransfer(CSL, u, me, new Date(), { to: you.address, lovelace: 5_000_000n, metadata: messageMetadata('for your eyes only') }), /message is not the one asked for/);
});

test('an amount below the output minimum for a long address is refused with the minimum (a Daedalus Byron one)', () => {
  const me = account();
  const byron = 'KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU';
  const build = (lovelace: bigint) => buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: byron, lovelace, ttlSlot: ttl() });
  assert.throws(() => build(1_000_000n), /must hold at least 1\.\d{6} ADA/);
  assert.doesNotThrow(() => build(1_200_000n));
  // An ordinary address takes 1 ADA, as before.
  assert.doesNotThrow(() => buildTransfer(CSL, { params: PARAMS, utxos: [utxo(me.address, 30_000_000n)], from: me.address, to: account().address, lovelace: 1_000_000n, ttlSlot: ttl() }));
});
