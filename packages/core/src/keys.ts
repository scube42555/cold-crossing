import { WalletSeeds, createKeystore } from '@midnightntwrk/wallet-sdk';
import { NETWORK_ID } from './config.js';

export { readSeed, seedFromHex, seedFromMnemonic } from './seed.js';

/**
 * Wallet SDK 2: one master seed gives three wallet seeds (shielded, unshielded, DUST) and the facade and every wallet start
 * from them; no transaction method takes a secret key any more. Only the unshielded keystore is created here, for signing.
 * Verified (11 Nov 2026): same addresses as the 1.x derivation from the same seed.
 * Compare the address `cold-export-public` prints with the one you already know before funding anything.
 */
export const deriveWalletKeys = (masterSeed: Uint8Array) => {
  const seeds = WalletSeeds.fromMasterSeed(masterSeed);
  const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, NETWORK_ID);
  return { seeds, unshieldedKeystore };
};

export type WalletKeys = ReturnType<typeof deriveWalletKeys>;

/**
 * Derive the keys, then wipe the master seed from memory. A wallet that kept a reference to the seed buffer instead of a
 * copy would silently change when it is wiped, so check that the address is the same afterwards and stop if it is not.
 * Verified (11 Nov 2026): `@scure/bip32`'s `HDKey.fromMasterSeed` hashes the seed via HMAC-SHA512 and stores only the
 * derived privateKey and chainCode — the original buffer is never retained. Zeroing it leaves the derived keys intact.
 */
export const deriveAndWipe = (masterSeed: Uint8Array): WalletKeys => {
  const keys = deriveWalletKeys(masterSeed);
  const before = keys.unshieldedKeystore.getBech32Address().asString();
  masterSeed.fill(0);
  if (keys.unshieldedKeystore.getBech32Address().asString() !== before) {
    throw new Error('Wiping the master seed changed the derived keys: the SDK keeps a reference to the buffer. Do not wipe it.');
  }
  return keys;
};
