// CIP-83 "basic" encrypted transaction messages (an addendum to CIP-20): the ada goal's --encrypt. Pure: no CSL, no SDK.
// The plaintext is the JSON of CIP-20's msg array (as the CIP says: "the whole content" of msg), encrypted as
//   openssl enc -e -aes-256-cbc -pbkdf2 -iter 10000 -a
// does it: "Salted__", an 8-byte random salt, then AES-256-CBC (PKCS#7) under a key and IV of PBKDF2-HMAC-SHA256
// (passphrase, salt, 10000 rounds, 48 bytes: 32 key + 16 IV), all in base64, which the metadata carries in 64-character
// lines: { enc: "basic", msg: [...] }. Wallets that support it (Eternl) ask for the passphrase to show the text; the CIP's
// default passphrase is "cardano", which anyone can try. The round count is the CIP's and weak against guessing: a
// passphrase for a real secret must be long and random.
import { cbc } from '@noble/ciphers/aes.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';

export const CIP83_METHOD = 'basic';
export const CIP83_ROUNDS = 10_000;
const SALTED = new TextEncoder().encode('Salted__');

const keyAndIv = (passphrase: string, salt: Uint8Array) => {
  const k = pbkdf2(sha256, new TextEncoder().encode(passphrase), salt, { c: CIP83_ROUNDS, dkLen: 48 });
  return { key: k.subarray(0, 32), iv: k.subarray(32, 48) };
};

const toBase64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

/** The CIP-83 base64 (one line) of `lines`, CIP-20's message lines. `salt` (8 bytes) is for tests; leave it out. */
export const encryptMessage = (lines: string[], passphrase: string, salt: Uint8Array = randomBytes(8)): string => {
  if (passphrase === '') throw new Error('An empty passphrase: give one (the CIP\'s default is "cardano", which anyone can try).');
  if (salt.length !== 8) throw new Error('internal: a CIP-83 salt is 8 bytes');
  const { key, iv } = keyAndIv(passphrase, salt);
  const body = cbc(key, iv).encrypt(new TextEncoder().encode(JSON.stringify(lines)));
  return toBase64(new Uint8Array([...SALTED, ...salt, ...body]));
};

/** Whether `b64` has the shape of CIP-83 basic ciphertext: base64 of "Salted__", a salt and whole AES blocks. */
export const isEncryptedMessage = (b64: string): boolean => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return false;
  const raw = Buffer.from(b64, 'base64');
  return raw.length >= 32 && (raw.length - 16) % 16 === 0 && raw.subarray(0, 8).equals(Buffer.from(SALTED));
};

/** The message lines inside CIP-83 basic ciphertext, or an error if the passphrase is wrong or it was changed. */
export const decryptMessage = (b64: string, passphrase: string): string[] => {
  if (!isEncryptedMessage(b64)) throw new Error('Not a CIP-83 encrypted message (base64 of "Salted__", a salt and AES blocks).');
  const raw = Uint8Array.from(Buffer.from(b64, 'base64'));
  const { key, iv } = keyAndIv(passphrase, raw.subarray(8, 16));
  let lines: unknown;
  try {
    lines = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(cbc(key, iv).decrypt(raw.subarray(16))));
  } catch {
    throw new Error('It does not open with this passphrase (or it was changed).');
  }
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) throw new Error('It opens, but holds no CIP-20 message lines.');
  return lines as string[];
};

/** `b64` in CIP-20's 64-character metadata lines. */
export const encryptedLines = (b64: string): string[] => b64.match(/.{1,64}/g) ?? [];
