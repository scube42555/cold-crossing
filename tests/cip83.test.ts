// CIP-83 encrypted transaction messages (packages/core/src/cip83.ts, the ada goal's --encrypt): OpenSSL's format, checked
// against OpenSSL itself and against the CIP's own example. Throwaway passphrases only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decryptMessage, encryptMessage, encryptedLines, isEncryptedMessage } from 'cold-crossing/cip83.js';
import { encryptedMessageMetadata, messageLines } from 'cold-crossing/cardano.js';

const salt = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

test('the same bytes as openssl enc -aes-256-cbc -pbkdf2 -iter 10000 for a fixed salt', () => {
  // OpenSSL 4.1.0, 2026-12-19: printf '%s' '["Thanks for the stream! ☕"]' | openssl enc -e -aes-256-cbc -pbkdf2 -iter 10000
  //   -a -A -S 0102030405060708 -pass pass:throwaway-vector-pass     (with -S it leaves out the "Salted__" + salt header)
  const body = Buffer.from('JmCyZJEMdwbvDN6EQ4T/P85X0jjrUr7kYzmiDfteu3Q=', 'base64');
  const want = Buffer.concat([Buffer.from('Salted__'), Buffer.from(salt), body]).toString('base64');
  assert.equal(encryptMessage(['Thanks for the stream! ☕'], 'throwaway-vector-pass', salt), want);
  assert.deepEqual(decryptMessage(want, 'throwaway-vector-pass'), ['Thanks for the stream! ☕']);
});

test('opens the example in CIP-83 itself (default passphrase "cardano")', () => {
  const b64 = 'U2FsdGVkX1/5Y0A7l8xK686rvLsmPviTlna2n3P/ADNm89Ynr1UPZ/Q6bynbe28Y' + '/zWYOB9PAGt+bq1L0z/W2LNHe92HTN/Fwz16aHa98TOsgM3q8tAR4NSqrLZVu1H7';
  assert.deepEqual(decryptMessage(b64, 'cardano'), ['Invoice-No: 123456789', 'Order-No: 7654321', 'Email: john@doe.com']);
});

test('a fresh salt each time; a wrong passphrase or a changed byte does not open', () => {
  const lines = messageLines('a longer message that needs more than one line of CIP-20 text, so the array has two entries');
  const a = encryptMessage(lines, 'throwaway-one');
  assert.notEqual(a, encryptMessage(lines, 'throwaway-one'));
  assert.deepEqual(decryptMessage(a, 'throwaway-one'), lines);
  assert.throws(() => decryptMessage(a, 'throwaway-two'), /does not open|no CIP-20/);
  const raw = Buffer.from(a, 'base64');
  raw[raw.length - 1]! ^= 1;
  assert.throws(() => decryptMessage(raw.toString('base64'), 'throwaway-one'), /does not open|no CIP-20/);
  assert.throws(() => encryptMessage(lines, ''), /empty passphrase/);
  assert.ok(isEncryptedMessage(a));
  assert.ok(!isEncryptedMessage('QUJDRA=='), 'no Salted__ header');
  assert.ok(!isEncryptedMessage(a + '!'));
});

test('the metadata: { enc: "basic", msg: 64-character lines }, refused for anything not ciphertext-shaped', () => {
  const b64 = encryptMessage(messageLines('x'.repeat(200)), 'throwaway-one');
  const md = encryptedMessageMetadata(b64);
  assert.equal(md.label, 674);
  const value = md.value as { enc: string; msg: string[] };
  assert.equal(value.enc, 'basic');
  assert.equal(value.msg.join(''), b64);
  assert.ok(value.msg.every((l) => l.length <= 64) && value.msg.length === encryptedLines(b64).length);
  assert.throws(() => encryptedMessageMetadata('hello'), /Not a CIP-83/);
  // The largest message fits the ciphertext cap.
  assert.doesNotThrow(() => encryptedMessageMetadata(encryptMessage(messageLines('é'.repeat(512)), 'throwaway-one')));
});
