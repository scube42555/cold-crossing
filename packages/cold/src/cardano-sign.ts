// Cold: check and sign a Cardano transfer built by the hot machine (BRIDGE-DESIGN.md phase B2). Offline.
// Cardano preprod unless --network mainnet (which also needs ALLOW_MAINNET=1): this machine's choice, never the file's.
//   read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC
//   read -rs COLD_CARDANO_PASSPHRASE; export COLD_CARDANO_PASSPHRASE   only if the wallet has a "25th word" (cardano-address
//                                                                       --passphrase from-utf8); compare the address first
//   node dist/cardano-sign.js [cardano-unsigned.json] [--out cardano-witness.json] [--network preprod|mainnet] [--expect-to <addr...> --expect-ada <amount> [--expect-message <text> | --expect-encrypted-message <base64>]]
//   node dist/cardano-sign.js --address        prints this wallet's Cardano address (of --network) and signs nothing
// --expect-to/--expect-ada (the optical `ada` goal, where the cold side asked for the payment): refused unless the
// transaction makes exactly that one payment, in ADA, besides change, and carries no metadata; with --expect-message,
// exactly that CIP-20 message (label 674) and nothing else; with --expect-encrypted-message, exactly that CIP-83
// ciphertext (made here by cardano-message --encrypt), shown only as encrypted.
//   ... --expect-lock bridge-config.json --expect-size <a size: 1|10|100 for tUSDM> --expect-sealed <hex>     (the optical `lock` goal)
// refused unless it makes exactly one payment besides change: that size of the bridged token to this machine's
// config's lock address, with at most 5 ADA beside it, and carries only the lock metadata with the destination sealed
// here by bridge-seal.
// The phrase is the Cardano wallet's (24 or 15 words, as Lace or Eternl show it), read from the environment and removed
// from it at once. Every check is in core/cardano.ts (checkTransfer); a typed SIGN is needed before anything is written.
// Writes only the signature (public): never the phrase or a key.
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { type CardanoNetwork, type CardanoUnsigned, type ExpectedPayment, CARDANO_NETWORKS, cardanoNetworkOf, checkTransfer, deriveCardanoAccount, encryptedMessageMetadata, messageMetadata, signTransfer } from './cardano.js';
import { sha256hex } from './mqr.js';
import { BRIDGE_METADATA_LABEL, lockMetadata } from './bridgeops.js';
import { nameNote, takeName } from './recipientname.js';
import { isAda, isBridgeAsset, sizeLabels } from './bridgeunit.js';

const args = process.argv.slice(2);
const valued = new Set(['--out', '--network', '--name', '--expect-to', '--expect-ada', '--expect-message', '--expect-encrypted-message', '--expect-lock', '--expect-size', '--expect-sealed']);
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
let network: CardanoNetwork = 'preprod';
try {
  network = cardanoNetworkOf(opts['--network'] ?? 'preprod', process.env.ALLOW_MAINNET === '1');
} catch (e) {
  console.error(`--network: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
const netLabel = CARDANO_NETWORKS[network].label;
if ('--name' in opts) {
  try {
    takeName(['--name', opts['--name']!]);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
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
  if ('--expect-message' in opts && '--expect-encrypted-message' in opts) {
    console.error('--expect-message or --expect-encrypted-message, not both.');
    process.exit(2);
  }
  for (const [option, make] of [['--expect-message', messageMetadata], ['--expect-encrypted-message', encryptedMessageMetadata]] as const) {
    if (!(option in opts)) continue;
    try {
      expect.metadata = make(opts[option]!);
    } catch (e) {
      console.error(`${option}: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
  }
} else if ('--expect-message' in opts || '--expect-encrypted-message' in opts) {
  console.error('--expect-message and --expect-encrypted-message go with --expect-to and --expect-ada.');
  process.exit(2);
}
if ('--expect-lock' in opts || '--expect-size' in opts || '--expect-sealed' in opts) {
  const sealed = opts['--expect-sealed'] ?? '';
  if (expect || !opts['--expect-lock'] || !opts['--expect-size'] || !/^(?:[0-9a-f]{2}){128}$/.test(sealed)) {
    console.error("--expect-lock <config>, --expect-size <one of the config's sizes> and --expect-sealed <128 bytes hex> go together, without --expect-to.");
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(opts['--expect-lock'], 'utf8'));
  if (config?.kind !== 'bridge-config' || typeof config.cardano?.lockAddress !== 'string' || typeof config.cardano?.asset !== 'string' || !isBridgeAsset(config.cardano.asset)) {
    console.error(`${opts['--expect-lock']} is not a bridge-config file.`);
    process.exit(2);
  }
  if (config.cardano.network !== network) {
    console.error(`${opts['--expect-lock']} is a bridge on Cardano ${String(config.cardano.network).slice(0, 12)}, and this signs for ${netLabel} (--network).`);
    process.exit(2);
  }
  const sizeIndex = sizeLabels(config.sizes).indexOf(opts['--expect-size']!);
  if (sizeIndex < 0) {
    console.error(`--expect-size must be one of the bridge's sizes: ${sizeLabels(config.sizes).join(', ')}.`);
    process.exit(2);
  }
  const quantity = BigInt(config.sizes[sizeIndex]);
  const metadata = { label: BRIDGE_METADATA_LABEL, value: lockMetadata(Uint8Array.from(Buffer.from(sealed, 'hex'))) };
  // An ADA bridge: the lock pays exactly the size in ADA alone. A token bridge: exactly the size of the token, and at
  // most 5 ADA beside it (its minimum).
  expect = isAda(config.cardano.asset)
    ? { to: config.cardano.lockAddress, lovelace: quantity, metadata }
    : { to: config.cardano.lockAddress, asset: { unit: config.cardano.asset, quantity }, maxLovelace: 5_000_000n, metadata };
}

const phrase = process.env.COLD_CARDANO_MNEMONIC?.trim().split(/\s+/).join(' ');
// The "25th word", if the wallet has one: taken exactly (spaces count), as cardano-address --passphrase from-utf8 does.
const passphrase = process.env.COLD_CARDANO_PASSPHRASE ?? '';
delete process.env.COLD_CARDANO_MNEMONIC;
delete process.env.COLD_CARDANO_PASSPHRASE;
if (!phrase) {
  console.error('COLD_CARDANO_MNEMONIC is not set. Set it with: read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC');
  process.exit(2);
}
if (!validateMnemonic(phrase, wordlist)) {
  console.error('COLD_CARDANO_MNEMONIC is not a valid recovery phrase (a word or the checksum is wrong).');
  process.exit(2);
}
const me = deriveCardanoAccount(CSL, mnemonicToEntropy(phrase, wordlist), network === 'mainnet', 0, passphrase);
// Said either way, never the value: a wrong or missing passphrase gives another wallet, with another address.
console.log(passphrase ? 'Cardano passphrase: set (COLD_CARDANO_PASSPHRASE; the address depends on it)' : 'Cardano passphrase: none');
if (args.includes('--address')) {
  console.log(`Cardano address: ${me.address}`);
  process.exit(0);
}
const raw = readFileSync(file);
const u = JSON.parse(raw.toString('utf8')) as CardanoUnsigned;
console.log(`Read ${file}: ${raw.length} bytes, SHA-256 ${sha256hex(raw).slice(0, 16)}... (compare with what the hot machine printed)`);
let checked;
try {
  checked = checkTransfer(CSL, u, me, new Date(), expect, network);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
console.log(`${netLabel} transfer:`);
// The name beside the payment it names: only on the line paying the address asked for (--expect-to).
for (const l of checked.lines) console.log(opts['--expect-to'] && l.startsWith('To:') && l.includes(` ${opts['--expect-to']} `) ? `${l}${nameNote(opts['--name'])}` : l);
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
