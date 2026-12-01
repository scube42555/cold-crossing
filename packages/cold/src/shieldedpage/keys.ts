// From a recovery phrase to both of the cold wallet's keys the shielded page needs: the unshielded signing key (a wrap
// spends NIGHT) and the shielded seed (every flow spends or receives shielded coins). The SDK's own derivation, as in
// coldpage/keys.ts, so the page and the Node scripts cannot disagree.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import { WalletSeeds, validateMnemonic } from '@midnightntwrk/wallet-sdk/hd';
import { mnemonicToSeedSync } from '@scure/bip39';
import { type ColdKeys, type NetworkName, keysFromUnshieldedSeed } from '../coldpage/core.js';
import { type Ledger, encodeShieldedAddress } from './core.js';

export type ShieldedColdKeys = {
  unshielded: ColdKeys;
  /** The shielded seed: ZswapSecretKeys.fromSeed(seed) is made for each use and cleared after it. Never shown. */
  shieldedSeed: Uint8Array;
  shieldedAddress: string;
};

/** The passphrase is used exactly as typed, as in the cold page: a wrong one gives a different, empty wallet. */
export const deriveShieldedColdKeys = (L: Ledger, phrase: string, passphrase: string, network: NetworkName): ShieldedColdKeys => {
  const mnemonic = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  if (!validateMnemonic(mnemonic)) throw new Error('Not a valid BIP-39 recovery phrase. Check the spelling and the order of the words.');
  const masterSeed = mnemonicToSeedSync(mnemonic, passphrase);
  try {
    const seeds = WalletSeeds.fromMasterSeed(masterSeed);
    try {
      const unshielded = keysFromUnshieldedSeed(L as never, seeds.unshielded, network);
      const shieldedSeed = new Uint8Array(seeds.shielded);
      const z = L.ZswapSecretKeys.fromSeed(shieldedSeed);
      try {
        return { unshielded, shieldedSeed, shieldedAddress: encodeShieldedAddress(network, { coinPublicKey: z.coinPublicKey, encryptionPublicKey: z.encryptionPublicKey }) };
      } finally {
        z.clear();
      }
    } finally {
      seeds.shielded.fill(0);
      seeds.unshielded.fill(0);
      seeds.dust.fill(0);
    }
  } finally {
    masterSeed.fill(0);
  }
};

/** Run `f` with this wallet's shielded secret keys, and clear them however it ends. */
export const withZswapKeys = async <T>(L: Ledger, seed: Uint8Array, f: (k: LedgerV9.ZswapSecretKeys) => T | Promise<T>): Promise<T> => {
  const k = L.ZswapSecretKeys.fromSeed(seed);
  try {
    return await f(k);
  } finally {
    try {
      k.clear();
    } catch {
      /* already cleared */
    }
  }
};
