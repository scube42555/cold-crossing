// The cold address book's sealing (OPTICAL-DESIGN.md, G5): only this wallet's seed opens it, and any change to the file,
// or another wallet's seed (including the same phrase with another passphrase), is refused. Throwaway seeds only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { BookError, openBook, sealBook } from 'cold-crossing/addressbook.js';
import { seedFromMnemonic } from 'cold-crossing/seed.js';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const plain = Buffer.from(JSON.stringify({ version: 1, entries: { bob: {} } }));

test('a sealed book opens with its own seed only', () => {
  const seed = randomBytes(64);
  const file = sealBook(seed, plain);
  assert.deepEqual(openBook(seed, file), plain);
  assert.throws(() => openBook(randomBytes(64), file), BookError);
  assert.ok(!file.includes('bob'), 'the names are not readable in the file');
});

test('each write has its own salt and IV', () => {
  const seed = randomBytes(64);
  const a = JSON.parse(sealBook(seed, plain));
  const b = JSON.parse(sealBook(seed, plain));
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.data, b.data);
});

test('any change to the file is refused', () => {
  const seed = randomBytes(64);
  const file = JSON.parse(sealBook(seed, plain));
  for (const field of ['salt', 'iv', 'data', 'tag']) {
    const bytes = Buffer.from(file[field], 'base64');
    bytes[0] ^= 1;
    const changed = JSON.stringify({ ...file, [field]: bytes.toString('base64') });
    assert.throws(() => openBook(seed, changed), BookError, field);
  }
  assert.throws(() => openBook(seed, JSON.stringify({ ...file, version: 2 })), BookError);
  assert.throws(() => openBook(seed, 'not json'), BookError);
});

test('the same phrase with another passphrase is another wallet', () => {
  const phrase = generateMnemonic(wordlist, 256);
  const file = sealBook(seedFromMnemonic(phrase), plain);
  assert.deepEqual(openBook(seedFromMnemonic(phrase), file), plain);
  assert.throws(() => openBook(seedFromMnemonic(phrase, 'x'), file), BookError);
});
