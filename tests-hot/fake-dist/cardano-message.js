// Stand-in for dist/cardano-message.js in the optical link tests: no real encryption. --encrypt reads the message on
// standard input and prints a ciphertext-shaped line (base64 of "Salted__", 8 bytes and the text, padded) that records
// the text, so a test can tell what was "encrypted". FAKE_MESSAGE_LOG, if set, gets a line per run saying which secrets
// reached it (never their values).
import { appendFileSync, readFileSync } from 'node:fs';

if (process.env.FAKE_MESSAGE_LOG) {
  appendFileSync(process.env.FAKE_MESSAGE_LOG, `passphrase=${process.env.MESSAGE_PASSPHRASE ? 'yes' : 'no'} cardano=${process.env.COLD_CARDANO_MNEMONIC ? 'yes' : 'no'} cold=${process.env.COLD_MNEMONIC ? 'yes' : 'no'}\n`);
}
if (process.argv[2] !== '--encrypt' || !process.env.MESSAGE_PASSPHRASE) {
  console.error('MESSAGE_PASSPHRASE is not set.');
  process.exit(2);
}
const text = readFileSync(0, 'utf8');
const body = Buffer.from(text.padEnd(Math.ceil((text.length + 1) / 16) * 16, '.'));
console.log('Encrypted message (CIP-83 basic, stand-in):');
console.log(Buffer.concat([Buffer.from('Salted__12345678'), body]).toString('base64'));
