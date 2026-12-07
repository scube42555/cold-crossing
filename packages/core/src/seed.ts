// Reading a wallet secret into a master seed. Kept apart from keys.ts so a script that needs only the seed (the address
// book) does not load the wallet SDK, which takes seconds. The phrase check is the SDK's own: BIP-39 with the English list.
import { Buffer } from 'node:buffer';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

/**
 * Turn a BIP-39 recovery phrase into the 64-byte seed the HD wallet expects.
 * The optional passphrase is the "25th word". It is case-sensitive and every character counts,
 * including spaces. A wrong passphrase does not fail: it silently gives a different, empty wallet.
 */
export const seedFromMnemonic = (phrase: string, passphrase = ''): Uint8Array => {
  const mnemonic = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  if (!validateMnemonic(mnemonic, english)) throw new Error('Not a valid BIP-39 recovery phrase.');
  return mnemonicToSeedSync(mnemonic, passphrase);
};

/** Decode a hex seed, rejecting anything Buffer.from would silently truncate. */
export const seedFromHex = (hex: string): Uint8Array => {
  if (!/^(?:[0-9a-fA-F]{2}){16,64}$/.test(hex)) throw new Error('A hex seed must be 32 to 128 hex characters.');
  return Buffer.from(hex, 'hex');
};

/**
 * Read a wallet secret from the environment, then remove it from the environment.
 * COLD uses COLD_MNEMONIC (and optionally COLD_PASSPHRASE) or COLD_SEED.
 * SPONSOR uses SPONSOR_MNEMONIC (and optionally SPONSOR_PASSPHRASE) or SPONSOR_SEED.
 * RECIPIENT (cold-address-book derive) uses RECIPIENT_MNEMONIC: only to work out another wallet's addresses.
 * Use different names so the wallets cannot be mixed up.
 * The passphrase is used exactly as given, never trimmed. It only applies to a recovery phrase, not a hex seed.
 */
export const readSeed = (role: 'COLD' | 'SPONSOR' | 'RECIPIENT'): Uint8Array => {
  const mnemonicName = `${role}_MNEMONIC`;
  const seedName = `${role}_SEED`;
  const passphraseName = `${role}_PASSPHRASE`;
  const mnemonic = process.env[mnemonicName];
  const hex = process.env[seedName];
  const passphrase = process.env[passphraseName];
  delete process.env[mnemonicName];
  delete process.env[seedName];
  delete process.env[passphraseName];

  if (mnemonic) return seedFromMnemonic(mnemonic, passphrase ?? '');
  if (mnemonic === '' && !hex) {
    // Present but empty is a different mistake from not set at all, and it is easy to make with `read -rs`.
    throw new Error(
      `${mnemonicName} is set but empty. With \`read -rs\`, the line was empty or the paste went to another command. ` +
        `Check the length (never the value) with: echo "\${#${mnemonicName}}"`,
    );
  }
  if (hex) {
    if (passphrase) throw new Error(`${passphraseName} only applies to ${mnemonicName}, not to ${seedName}.`);
    return seedFromHex(hex.trim());
  }
  throw new Error(`Set ${mnemonicName} (and ${passphraseName} if it has one) or ${seedName}.`);
};
