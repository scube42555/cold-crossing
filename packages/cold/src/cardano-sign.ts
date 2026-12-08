// Cold: check and sign a Cardano preprod transfer built by the hot machine (BRIDGE-DESIGN.md phase B2). Offline.
//   read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC
//   node dist/cardano-sign.js [cardano-unsigned.json] [--out cardano-witness.json] [--expect-to <addr_test1...> --expect-ada <amount>]
//   node dist/cardano-sign.js --address        prints this wallet's Cardano preprod address and signs nothing
// --expect-to/--expect-ada (the optical `ada` goal, where the cold side asked for the payment): refused unless the
// transaction makes exactly that one payment, in ADA, besides change.
// The phrase is the Cardano wallet's (24 or 15 words, as Lace or Eternl show it), read from the environment and removed
// from it at once. Every check is in core/cardano.ts (checkTransfer); a typed SIGN is needed before anything is written.
// Writes only the signature (public): never the phrase or a key.
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { type CardanoUnsigned, type ExpectedPayment, checkTransfer, deriveCardanoAccount, signTransfer } from './cardano.js';
import { sha256hex } from './mqr.js';

const args = process.argv.slice(2);
const valued = new Set(['--out', '--expect-to', '--expect-ada']);
const opts: Record<string, string> = {};
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (valued.has(a)) {
    if (args[i + 1] === undefined) {
      console.error(`${a} needs a value.`);
      process.exit(2);
    }
    opts[a] = args[++i]!;
  } else if (a.startsWith('--') && a !== '--address') {
    console.error(`Unknown option ${a}.`);
    process.exit(2);
  } else if (a !== '--address') positional.push(a);
}
const out = opts['--out'] ?? 'cardano-witness.json';
const file = positional[0] ?? 'cardano-unsigned.json';
let expect: ExpectedPayment | undefined;
if ('--expect-to' in opts || '--expect-ada' in opts) {
  const adaText = opts['--expect-ada'] ?? '';
  if (!opts['--expect-to'] || !/^\d+(\.\d{1,6})?$/.test(adaText)) {
    console.error('--expect-to and --expect-ada go together: an address and an ADA amount (up to 6 decimals).');
    process.exit(2);
  }
  const [whole, frac = ''] = adaText.split('.');
  expect = { to: opts['--expect-to'], lovelace: BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0')) };
}

const phrase = process.env.COLD_CARDANO_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.COLD_CARDANO_MNEMONIC;
if (!phrase) {
  console.error('COLD_CARDANO_MNEMONIC is not set. Set it with: read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC');
  process.exit(2);
}
if (!validateMnemonic(phrase, wordlist)) {
  console.error('COLD_CARDANO_MNEMONIC is not a valid recovery phrase (a word or the checksum is wrong).');
  process.exit(2);
}
const me = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase, wordlist));
if (args.includes('--address')) {
  console.log(`Cardano address: ${me.address}`);
  process.exit(0);
}
const raw = readFileSync(file);
const u = JSON.parse(raw.toString('utf8')) as CardanoUnsigned;
console.log(`Read ${file}: ${raw.length} bytes, SHA-256 ${sha256hex(raw).slice(0, 16)}... (compare with what the hot machine printed)`);
let checked;
try {
  checked = checkTransfer(CSL, u, me, new Date(), expect);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
console.log('Cardano preprod transfer:');
for (const l of checked.lines) console.log(l);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check where it sends and how much. Type SIGN to sign: ');
rl.close();
if (answer.trim() !== 'SIGN') {
  console.log('Cancelled. Nothing was signed.');
  process.exit(1);
}
const text = JSON.stringify(signTransfer(CSL, u, me), null, 2) + '\n';
writeFileSync(out, text);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): the signature only. Take it to the hot machine (file or qr-send --kind cwitness).`);
