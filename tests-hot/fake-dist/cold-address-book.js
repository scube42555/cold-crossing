// Stand-in for dist/cold-address-book.js in the optical link tests: no crypto, no SDK. The "sealed" book is plain JSON
// with a hash of the cold marker, so another marker is refused as the real script refuses another wallet's book.
// FAKE_BOOK_LOG, if set, gets a line per run saying which secrets reached it (never their values).
// derive prints FAKE_DERIVED (per network, the three addresses and for preprod and mainnet a Cardano one), for the
// networks asked for, and its cardanoSkipped if there is one.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => (rest.indexOf(name) >= 0 ? rest[rest.indexOf(name) + 1] : undefined);
const book = flag('--book') ?? 'address-book.enc';
const owner = createHash('sha256').update(process.env.COLD_MNEMONIC ?? '').digest('hex');
if (process.env.FAKE_BOOK_LOG) {
  appendFileSync(process.env.FAKE_BOOK_LOG, `${command} cold=${process.env.COLD_MNEMONIC ? 'yes' : 'no'} recipient=${process.env.RECIPIENT_MNEMONIC ? 'yes' : 'no'} network=${process.env.MIDNIGHT_NETWORK}\n`);
}
const open = () => {
  const file = JSON.parse(readFileSync(book, 'utf8'));
  if (file.owner !== owner) {
    console.error('The address book does not open with this phrase: it is another wallet\'s book, or it was changed after it was written. It is not used.');
    process.exit(3);
  }
  return file.book;
};
if (command === 'read') {
  if (!process.env.COLD_MNEMONIC) process.exit(2);
  console.log(`BOOK ${JSON.stringify(existsSync(book) ? open() : { version: 1, entries: {} })}`);
} else if (command === 'write') {
  if (!process.env.COLD_MNEMONIC) process.exit(2);
  const next = JSON.parse(readFileSync(0, 'utf8'));
  if (existsSync(book)) open();
  writeFileSync(`${book}.tmp`, JSON.stringify({ owner, book: next }));
  renameSync(`${book}.tmp`, book);
  console.log(`Wrote ${book}: ${Object.keys(next.entries).length} name(s), sealed with this wallet's key.`);
} else if (command === 'derive') {
  if (!process.env.RECIPIENT_MNEMONIC) process.exit(2);
  const all = JSON.parse(process.env.FAKE_DERIVED);
  const out = Object.fromEntries(flag('--networks').split(',').map((n) => [n, all[n]]));
  if (all.cardanoSkipped) out.cardanoSkipped = all.cardanoSkipped;
  console.log(`DERIVED ${JSON.stringify(out)}`);
} else {
  process.exit(2);
}
process.exit(0);
