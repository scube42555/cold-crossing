// The cold address book's sealing (OPTICAL-DESIGN.md, G5). The book is kept on the cold USB stick, which could pass
// through the hot machine, so it is encrypted AND authenticated with a key derived from the cold wallet's seed: without
// the phrase it can be neither read nor changed, and a book changed or swapped for another wallet's does not open.
//
// Key: HKDF-SHA256 over the master seed (the 64-byte BIP-39 seed, so the passphrase counts too), a fresh random salt
// per write, and an info string of its own, so the key is unrelated to every wallet key from the same seed.
// Cipher: AES-256-GCM with a fresh 12-byte IV per write; the file's header fields are its additional data.
//
// What it does not stop: a copy of an OLDER book of the same wallet put back in place of the current one (it opens,
// and is missing the newest entries). Losing entries is visible; no address can be changed or added that way.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const BOOK_FORMAT = 'cold-crossing address book';
export const BOOK_VERSION = 1;
const INFO = 'cold-crossing address-book key v1';
const MAX_BOOK = 1024 * 1024;

export class BookError extends Error {}

const keyFor = (master: Uint8Array, salt: Buffer): Buffer => Buffer.from(hkdfSync('sha256', master, salt, INFO, 32));
const additional = (salt: string, iv: string): Buffer => Buffer.from(`${BOOK_FORMAT} v${BOOK_VERSION} ${salt} ${iv}`, 'utf8');

/** The file's text for `plain` (the book's JSON), sealed for this seed. */
export const sealBook = (master: Uint8Array, plain: Buffer): string => {
  if (plain.length > MAX_BOOK) throw new BookError(`The address book is larger than ${MAX_BOOK} bytes.`);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = keyFor(master, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(additional(salt.toString('base64'), iv.toString('base64')));
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    const file = {
      format: BOOK_FORMAT,
      version: BOOK_VERSION,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      data: data.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
    return JSON.stringify(file, null, 1) + '\n';
  } finally {
    key.fill(0);
  }
};

const b64 = (v: unknown, name: string, len?: number): Buffer => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) throw new BookError(`The address book's ${name} is malformed.`);
  const b = Buffer.from(v, 'base64');
  if (len !== undefined && b.length !== len) throw new BookError(`The address book's ${name} is malformed.`);
  return b;
};

/** The book's JSON from the file's text, or BookError: not a book, another wallet's, or changed since it was written. */
export const openBook = (master: Uint8Array, text: string): Buffer => {
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new BookError('The address book file is not a sealed book (not JSON).');
  }
  if (typeof file !== 'object' || file === null || file.format !== BOOK_FORMAT) {
    throw new BookError('The address book file is not a sealed book.');
  }
  if (file.version !== BOOK_VERSION) throw new BookError(`The address book is version ${String(file.version)}; this script reads ${BOOK_VERSION}.`);
  const salt = b64(file.salt, 'salt', 16);
  const iv = b64(file.iv, 'iv', 12);
  const tag = b64(file.tag, 'tag', 16);
  const data = b64(file.data, 'data');
  const key = keyFor(master, salt);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(additional(file.salt as string, file.iv as string));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new BookError(
      'The address book does not open with this phrase: it is another wallet\'s book, or it was changed after it was written. It is not used.',
    );
  } finally {
    key.fill(0);
  }
};
