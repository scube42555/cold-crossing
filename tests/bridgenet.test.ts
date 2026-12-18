// A bridge's networks (packages/core/src/bridgenet.ts, cardano.ts): a test bridge on Cardano preprod, a mainnet bridge
// on Cardano mainnet, each with its own addresses and slot clock, mainnet only when asked for. Offline, with throwaway
// phrases and made-up coins; nothing here touches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeConfigOf, deriveHotShare, deriveOperatorKeys, lockScript, operatorPublic } from 'cold-crossing/bridgeops.js';
import { bridgeNetworks, bridgeNetworksHere, bridgeNetworksOf } from 'cold-crossing/bridgenet.js';
import { networkOfAddress } from 'cold-crossing/bridgepayout.js';
import {
  buildTransfer, cardanoNetworkOf, checkTransfer, deriveCardanoAccount, networkOfAddressText, preprodSlotOf, signTransfer, slotOf, timeOf,
} from 'cold-crossing/cardano.js';

const phrase = () => generateMnemonic(wordlist, 256);
const PARAMS = { min_fee_a: 44, min_fee_b: 155381, max_tx_size: 16384, max_val_size: '5000', key_deposit: '2000000', pool_deposit: '500000000', coins_per_utxo_size: '4310', min_fee_ref_script_cost_per_byte: 15 };
const hash = () => randomBytes(32).toString('hex');

test('networks by name: preprod always, mainnet only when allowed, nothing else', () => {
  assert.equal(cardanoNetworkOf('preprod', false), 'preprod');
  assert.equal(cardanoNetworkOf('mainnet', true), 'mainnet');
  assert.throws(() => cardanoNetworkOf('mainnet', false), /ALLOW_MAINNET=1/);
  for (const bad of ['preview', 'Mainnet', '', undefined, 1]) assert.throws(() => cardanoNetworkOf(bad, true), /preprod or mainnet/);
  assert.equal(networkOfAddressText('addr_test1qxyz', false), 'preprod');
  assert.equal(networkOfAddressText('addr1qxyz', true), 'mainnet');
  assert.throws(() => networkOfAddressText('addr1qxyz', false), /ALLOW_MAINNET=1/);
  assert.equal(networkOfAddressText('stake1uxyz', true), undefined);
});

test('the pairs: test with test, mainnet with mainnet; the script runs on the Midnight network of the config', () => {
  assert.equal(bridgeNetworks('preprod', 'preview', false).label, 'Cardano preprod <-> Midnight preview');
  assert.equal(bridgeNetworks('preprod', 'preprod', false).midnight, 'preprod');
  const main = bridgeNetworks('mainnet', 'mainnet', true);
  assert.deepEqual([main.cardano, main.midnight, main.prefix, main.mainnet], ['mainnet', 'mainnet', 'addr', true]);
  assert.throws(() => bridgeNetworks('mainnet', 'mainnet', false), /ALLOW_MAINNET=1/);
  assert.throws(() => bridgeNetworks('preprod', 'mainnet', true), /test network goes with a test network/);
  assert.throws(() => bridgeNetworks('mainnet', 'preview', true), /test network goes with a test network/);
  assert.throws(() => bridgeNetworks('preprod', 'devnet', true), /Not a Midnight network/);
  const config = { cardano: { network: 'preprod' }, midnight: { network: 'preview' } };
  assert.equal(bridgeNetworksOf(config, false).prefix, 'addr_test');
  assert.equal(bridgeNetworksHere(config, 'preview', false).midnight, 'preview');
  assert.throws(() => bridgeNetworksHere(config, 'preprod', false), /set MIDNIGHT_NETWORK=preview/);
  assert.throws(() => bridgeNetworksOf({}, true), /Not a Cardano network/);
});

test('slot clocks: preprod as before; mainnet from the Shelley start (slot 4492800 at 2020-07-29 21:44:51 UTC)', () => {
  const shelley = new Date('2020-07-29T21:44:51Z');
  assert.equal(slotOf('mainnet', shelley), 4_492_800);
  assert.equal(timeOf('mainnet', 4_492_800).toISOString(), '2020-07-29T21:44:51.000Z');
  const now = new Date();
  assert.equal(slotOf('preprod', now), preprodSlotOf(now));
  assert.equal(slotOf('preprod', new Date('2022-06-21T00:00:00Z')), 86_400, "preprod's Shelley start");
});

test('a mainnet bridge: the same keys, mainnet addresses, and its config says so', () => {
  const op = phrase();
  const hot = phrase();
  const keys = deriveOperatorKeys(CSL, op, 1, 'mainnet');
  const shareMain = deriveHotShare(CSL, hot, 1, 'mainnet');
  const shareTest = deriveHotShare(CSL, hot, 1);
  assert.equal(shareMain.paymentKeyHashHex, shareTest.paymentKeyHashHex, 'a key is the same on every network');
  assert.equal(keys.coldShare.paymentKeyHashHex, deriveOperatorKeys(CSL, op, 1).coldShare.paymentKeyHashHex);
  assert.match(shareMain.address, /^addr1/);
  assert.match(shareTest.address, /^addr_test1/);
  const lockMain = lockScript(CSL, shareMain.paymentKeyHashHex, keys.coldShare.paymentKeyHashHex, 'mainnet');
  const lockTest = lockScript(CSL, shareMain.paymentKeyHashHex, keys.coldShare.paymentKeyHashHex);
  assert.equal(lockMain.scriptHashHex, lockTest.scriptHashHex, 'one script, two addresses');
  assert.match(lockMain.address, /^addr1w/);
  assert.equal(networkOfAddress(CSL, lockMain.address), 'mainnet');
  assert.equal(networkOfAddress(CSL, lockTest.address), 'preprod');
  const config = bridgeConfigOf({ ...operatorPublic(keys, 1), bridgeIndex: 1 }, shareMain.paymentKeyHashHex, lockMain, 'lovelace', ['5000000', '50000000', '500000000'], null, { cardano: 'mainnet', midnight: 'mainnet' });
  assert.equal(config.cardano.network, 'mainnet');
  assert.equal(config.midnight.network, 'mainnet');
  assert.equal(bridgeNetworksOf(config, true).label, 'Cardano mainnet <-> Midnight mainnet');
  const old = bridgeConfigOf({ ...operatorPublic(keys, 1), bridgeIndex: 1 }, shareTest.paymentKeyHashHex, lockTest, 'lovelace', ['5000000', '50000000', '500000000'], null);
  assert.deepEqual([old.cardano.network, old.midnight.network], ['preprod', 'preview'], 'a test bridge as before, by default');
});

test('signing: the cold side signs only for the network it was told, never what the file says', () => {
  const entropy = mnemonicToEntropy(phrase(), wordlist);
  const mainMe = deriveCardanoAccount(CSL, entropy, true);
  const testMe = deriveCardanoAccount(CSL, entropy, false);
  const mainTo = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist), true).address;
  const testTo = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase(), wordlist), false).address;
  const coin = (address: string) => ({ txHash: hash(), index: 0, address, amount: [{ unit: 'lovelace', quantity: '20000000' }], plain: true });
  const ttlMain = slotOf('mainnet', new Date(Date.now() + 3600_000));
  const u = buildTransfer(CSL, { params: PARAMS, utxos: [coin(mainMe.address)], from: mainMe.address, to: mainTo, lovelace: 3_000_000n, ttlSlot: ttlMain, network: 'mainnet' });
  assert.equal(u.network, 'mainnet');
  const checked = checkTransfer(CSL, u, mainMe, new Date(), { to: mainTo, lovelace: 3_000_000n }, 'mainnet');
  assert.ok(checked.lines.some((l) => l.includes(mainTo)));
  const expires = checked.lines.find((l) => l.startsWith('Expires:'))!;
  assert.ok(!expires.includes('ALREADY PAST'), 'the mainnet clock, not preprod’s');
  assert.equal(signTransfer(CSL, u, mainMe).network, 'mainnet');
  // The same file on a machine told preprod: refused, whatever it says about itself.
  assert.throws(() => checkTransfer(CSL, u, testMe, new Date(), undefined, 'preprod'), /signs only for Cardano preprod/);
  assert.throws(() => checkTransfer(CSL, { ...u, network: 'preprod' }, testMe, new Date(), undefined, 'preprod'), /not a Cardano preprod address|network id/);
  // Told mainnet but given the test-network wallet: refused before anything is shown.
  assert.throws(() => checkTransfer(CSL, u, testMe, new Date(), undefined, 'mainnet'), /signing wallet's address is not a Cardano MAINNET one/);
  // A preprod transfer as before, and not signable as mainnet.
  const t = buildTransfer(CSL, { params: PARAMS, utxos: [coin(testMe.address)], from: testMe.address, to: testTo, lovelace: 3_000_000n, ttlSlot: preprodSlotOf(new Date()) + 3600 });
  assert.equal(t.network, 'preprod');
  checkTransfer(CSL, t, testMe, new Date(), { to: testTo, lovelace: 3_000_000n });
  assert.throws(() => checkTransfer(CSL, t, mainMe, new Date(), undefined, 'mainnet'), /signs only for Cardano MAINNET/);
  // The builder refuses an address of the other network.
  assert.throws(() => buildTransfer(CSL, { params: PARAMS, utxos: [coin(mainMe.address)], from: mainMe.address, to: testTo, lovelace: 3_000_000n, ttlSlot: ttlMain, network: 'mainnet' }), /not a Cardano MAINNET address/);
  assert.throws(() => checkTransfer(CSL, u, mainMe, new Date(), { to: testTo, lovelace: 3_000_000n }, 'mainnet'), /not a Cardano MAINNET address/);
});
