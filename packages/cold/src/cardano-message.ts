// Cold: encrypt a Cardano transfer's message for CIP-83 (the ada goal's --encrypt), or open one. Offline.
//   read -rs MESSAGE_PASSPHRASE; export MESSAGE_PASSPHRASE
//   node dist/cardano-message.js --encrypt  < message.txt     prints the ciphertext (base64, one line) for --encrypted-message
//   node dist/cardano-message.js --decrypt  < ciphertext.txt  prints the message, as a recipient's wallet would show it
// The text and the ciphertext come on standard input (one trailing line break dropped; for --decrypt, line breaks and
// spaces are ignored, so the 64-character lines of a transaction's metadata may be pasted as they are). The passphrase
// is read from the environment and removed from it at once; it is never printed or written. An encryption is opened
// again here before it is printed, so a ciphertext that does not open with the passphrase never leaves.
// The format (core/cip83.ts) is OpenSSL's, so a recipient without such a wallet can open the base64 with
//   openssl enc -d -aes-256-cbc -pbkdf2 -iter 10000 -a -A
// which prints the message lines as a JSON array.
import { readFileSync } from 'node:fs';
import { messageLines } from './cardano.js';
import { decryptMessage, encryptMessage, encryptedLines } from './cip83.js';

const mode = process.argv[2];
const passphrase = process.env.MESSAGE_PASSPHRASE ?? '';
delete process.env.MESSAGE_PASSPHRASE;
if (process.argv.length !== 3 || (mode !== '--encrypt' && mode !== '--decrypt')) {
  console.error('Usage: node dist/cardano-message.js --encrypt|--decrypt < input   (MESSAGE_PASSPHRASE in the environment)');
  process.exit(2);
}
if (passphrase === '') {
  console.error('MESSAGE_PASSPHRASE is not set. Set it with: read -rs MESSAGE_PASSPHRASE; export MESSAGE_PASSPHRASE');
  process.exit(2);
}
const input = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
try {
  if (mode === '--encrypt') {
    const lines = messageLines(input);
    const b64 = encryptMessage(lines, passphrase);
    if (JSON.stringify(decryptMessage(b64, passphrase)) !== JSON.stringify(lines)) throw new Error('internal: the encryption did not open again');
    if (passphrase === 'cardano') console.warn('Note: "cardano" is CIP-83\'s default passphrase: anyone can open this message.');
    console.log(`Encrypted message (CIP-83 basic, ${lines.length} line(s) of text, ${encryptedLines(b64).length} line(s) of ciphertext):`);
    console.log(b64);
  } else {
    // Someone else's message: anything that could steer this terminal is shown as ?.
    for (const l of decryptMessage(input.replace(/\s+/g, ''), passphrase)) console.log(l.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu, '?'));
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
