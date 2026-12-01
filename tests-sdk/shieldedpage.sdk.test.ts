// The cold shielded page's own code (packages/cold/src/shieldedpage/) against the wallet SDK: shielded addresses, keys,
// and the NIGHT inputs a wrap adds to the deposit call, which cold-deposit gets from the SDK's balancer. Throwaway keys,
// made-up snapshots, a stand-in contract state; offline, no proving. The wrap comparison needs the compiled contract
// (packages/contract/src/managed/wnight) and is skipped without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { firstValueFrom, timeout } from 'rxjs';
import {
  DustWallet,
  MidnightBech32m,
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
  ShieldedWallet,
  UnshieldedWallet,
  WalletFacade,
  WalletTransaction,
  generateMnemonicWords,
} from '@midnightntwrk/wallet-sdk';
import * as L from '@midnightntwrk/ledger-v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { NETWORK, NETWORK_ID, coldEndpoints, walletConfig } from 'cold-crossing/config.js';
import { deriveAndWipe, seedFromMnemonic } from 'cold-crossing/keys.js';
import { toHex } from 'cold-crossing/hex.js';
import { type NetworkName, checkSnapshot, keysFromUnshieldedSeed } from 'cold-crossing/coldpage/core.js';
import { addNightInputs, decodeShieldedAddress, encodeShieldedAddress, planNight } from 'cold-crossing/shieldedpage/core.js';
import { deriveShieldedColdKeys } from 'cold-crossing/shieldedpage/keys.js';
import { buildContractCall } from 'cold-crossing/coldcontract.js';

const network = NETWORK as NetworkName;
const NIGHT = '0'.repeat(64);
const sdkShielded = (k: L.ZswapSecretKeys) =>
  MidnightBech32m.encode(
    NETWORK_ID,
    new ShieldedAddress(ShieldedCoinPublicKey.fromHexString(k.coinPublicKey), ShieldedEncryptionPublicKey.fromHexString(k.encryptionPublicKey)),
  ).asString();

test('shielded addresses: the page writes and reads them as the SDK does, and refuses other kinds and networks', () => {
  for (let i = 0; i < 5; i++) {
    const k = L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
    const sdk = sdkShielded(k);
    assert.equal(encodeShieldedAddress(network, { coinPublicKey: k.coinPublicKey, encryptionPublicKey: k.encryptionPublicKey }), sdk);
    assert.deepEqual(decodeShieldedAddress(network, ` ${sdk}\n`), { coinPublicKey: k.coinPublicKey, encryptionPublicKey: k.encryptionPublicKey });
    k.clear();
  }
  const unshielded = deriveAndWipe(randomBytes(64)).unshieldedKeystore.getBech32Address().asString();
  assert.throws(() => decodeShieldedAddress(network, unshielded), /"addr" address/);
  const k = L.ZswapSecretKeys.fromSeed(new Uint8Array(randomBytes(32)));
  const other = encodeShieldedAddress('preview', { coinPublicKey: k.coinPublicKey, encryptionPublicKey: k.encryptionPublicKey });
  assert.throws(() => decodeShieldedAddress(network, other), /preview address/);
  assert.throws(() => decodeShieldedAddress(network, sdkShielded(k).slice(0, -1) + 'q'), /checksum/);
  k.clear();
});

test('keys: the page derives the same unshielded and shielded addresses as the Node scripts', () => {
  for (const passphrase of ['', ' Some passphrase ']) {
    const phrase = generateMnemonicWords().join(' ');
    const sdk = deriveAndWipe(seedFromMnemonic(phrase, passphrase));
    const page = deriveShieldedColdKeys(L, phrase.toUpperCase(), passphrase, network);
    assert.equal(page.unshielded.address, sdk.unshieldedKeystore.getBech32Address().asString());
    const z = L.ZswapSecretKeys.fromSeed(sdk.seeds.shielded);
    assert.equal(page.shieldedAddress, sdkShielded(z));
    assert.deepEqual([...page.shieldedSeed], [...sdk.seeds.shielded]);
    z.clear();
  }
});

const managed = new URL('../../packages/contract/src/managed/wnight/', import.meta.url);
const compiled = existsSync(new URL('contract/index.js', managed));

test('wrap: the NIGHT inputs and change the page adds are the ones the SDK balancer adds for cold-deposit', { skip: !compiled && 'no compiled contract' }, async () => {
  const { Contract } = await import(new URL('contract/index.js', managed).href);
  const contract = new Contract({});
  const wallet = deriveAndWipe(randomBytes(64));
  const keys = keysFromUnshieldedSeed(L as never, wallet.seeds.unshielded, network);
  const z = L.ZswapSecretKeys.fromSeed(wallet.seeds.shielded);
  const address = R.sampleContractAddress();
  const init = await contract.initialState(R.createConstructorContext(undefined, z.coinPublicKey));
  const cs = init.currentContractState;
  for (const c of ['deposit', 'redeem']) {
    const op = new R.ContractOperation();
    op.verifierKey = new Uint8Array(readFileSync(new URL(`keys/${c}.verifier`, managed)));
    cs.setOperation(c, op);
  }
  const states = {
    address,
    contractState: L.ContractState.deserialize(cs.serialize()),
    zswapChainState: new L.ZswapChainState(),
    ledgerParameters: L.LedgerParameters.initialParameters(),
  };
  const snapshot = JSON.stringify({
    version: 'v2',
    writtenBy: 'v2',
    publicKey: { publicKey: keys.publicKey, addressHex: keys.addressHex, address: keys.address },
    state: {
      availableUtxos: [80_000_000n, 3_000_000n, 700_000n, 1_500_000n].map((value, i) => ({
        utxo: { value: value.toString(), owner: keys.address, type: NIGHT, intentHash: toHex(randomBytes(32)), outputNo: i },
        meta: { ctime: '2026-11-06T22:22:54.000Z', registeredForDustGeneration: false },
      })),
      pendingUtxos: [],
    },
    protocolVersion: '2001100',
    appliedId: '737342',
    networkId: network,
  });
  const info = checkSnapshot(snapshot, { network, address: keys.address });

  const refuse = () => Promise.reject(new Error('requested on the cold machine'));
  const facade = await WalletFacade.init({
    configuration: walletConfig(coldEndpoints()),
    provingService: () => ({ prove: refuse }) as never,
    submissionService: () => ({ submitTransaction: refuse, close: () => Promise.resolve() }) as never,
    shielded: (cfg) => ShieldedWallet(cfg).startWithSeed(wallet.seeds.shielded),
    unshielded: (cfg) => UnshieldedWallet(cfg).restore(snapshot),
    dust: (cfg) => DustWallet(cfg).startWithSeed(wallet.seeds.dust),
  });
  await facade.start(wallet.seeds);
  const state = await firstValueFrom(facade.state().pipe(timeout(30_000)));
  try {
    const now = new Date();
    const ttl = new Date(Math.floor(now.getTime() / 1000) * 1000 + 3600_000);
    // 1.5 NIGHT: the smallest coins first (0.7 + 1.5). 2.2 NIGHT: exactly those two, no change. 50 NIGHT: the big one too.
    for (const amount of [1_500_000n, 2_200_000n, 50_000_000n]) {
      const built = await buildContractCall(L, R, contract, states, {
        circuitId: 'deposit', args: [amount, new Uint8Array(randomBytes(32))], coinPublicKey: z.coinPublicKey, encryptionPublicKey: z.encryptionPublicKey, networkId: network, ttl, now,
      }, (b) => toHex(new Uint8Array(b)));
      const bytes = built.tx.serialize();
      const unproven = () => L.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', bytes) as unknown as L.UnprovenTransaction;

      const plan = planNight(info, amount);
      const mine = addNightInputs(L, unproven(), plan, keys);
      const recipe = await facade.balanceUnprovenTransaction(WalletTransaction.adopt('Unproven', unproven(), state.activeProtocolVersion) as never, {
        ttl,
        tokenKindsToBalance: ['unshielded'],
      });
      const theirs = L.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', (recipe.transaction as unknown as { serialize: () => Uint8Array }).serialize()) as unknown as L.UnprovenTransaction;
      const offerOf = (tx: L.UnprovenTransaction) => {
        const intents = [...(tx.intents ?? new Map()).entries()];
        assert.equal(intents.length, 1);
        const [segment, intent] = intents[0]!;
        const o = intent.guaranteedUnshieldedOffer!;
        assert.equal(intent.fallibleUnshieldedOffer, undefined);
        return {
          segment,
          inputs: o.inputs.map((i: L.UtxoSpend) => `${i.intentHash}#${i.outputNo}:${i.value}:${i.owner.value}`).sort(),
          outputs: o.outputs.map((x: L.UtxoOutput) => `${x.owner}:${x.type}:${x.value}`).sort(),
        };
      };
      const a = offerOf(mine);
      const b = offerOf(theirs);
      assert.deepEqual(a.inputs, b.inputs, `inputs for ${amount}`);
      assert.deepEqual(a.outputs, b.outputs, `change for ${amount}`);
      // The page also signed them, over the same intent data the SDK's signRecipe signs.
      const signed = [...mine.intents!.values()][0]!.guaranteedUnshieldedOffer!;
      assert.equal(signed.signatures.length, signed.inputs.length);
      const data = [...mine.intents!.values()][0]!.signatureData(a.segment);
      for (const s of signed.signatures) assert.ok(L.verifySignature(keys.publicKey, data, (s as unknown as { value: L.Signature }).value));
      // Release what the SDK booked, so the next amount sees every coin again.
      await facade.revert(recipe as never, 'test');
    }
  } finally {
    z.clear();
    await facade.stop();
  }
});
