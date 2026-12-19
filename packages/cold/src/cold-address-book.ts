// Run on the COLD machine, by tools/optical_cold.py (OPTICAL-DESIGN.md, G5). The address book, sealed with a key from
// COLD_MNEMONIC (addressbook.ts), and the addresses of another wallet from its phrase. Nothing secret is printed or
// written: the book holds public addresses only, and the phrases are read from the environment and wiped.
//
//   node dist/cold-address-book.js read  [--book address-book.enc]
//       prints the book as one line, BOOK {...}; no file yet gives an empty book
//   node dist/cold-address-book.js write [--book address-book.enc]     (the new book's JSON on stdin)
//       checks every entry (Midnight addresses are decoded for their network), seals it and replaces the file whole;
//       an existing file must open with this phrase first, so another wallet's book is never written over
//   node dist/cold-address-book.js derive --networks preview,preprod,mainnet   (RECIPIENT_MNEMONIC, not COLD_MNEMONIC)
//       prints DERIVED {"<net>": {"unshielded","shielded","dust"[,"cardano"]}, ...}: the Midnight addresses of that phrase,
//       and for preprod and mainnet its Cardano base address (CIP-1852 account 0, address 0, as Lace and Eternl show).
//       A phrase with RECIPIENT_PASSPHRASE, or a RECIPIENT_SEED, has no Cardano address here: Cardano wallets do not use a
//       BIP-39 passphrase and need the phrase itself, so "cardanoSkipped" says why instead of giving another wallet's address.
// read and write load only the address codecs and the seed reader (well under a second); derive loads the wallet SDK.
import './redact.js';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import {
  DustAddress, MidnightBech32m, ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey, UnshieldedAddress,
} from '@midnightntwrk/wallet-sdk/address-format';
import { readSeed } from './seed.js';
import { BookError, openBook, sealBook } from './addressbook.js';

const argv = process.argv.slice(2);
const command = argv.shift();
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (!v) throw new Error(`${name} needs a value.`);
  argv.splice(i, 2);
  return v;
};

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const PLACE = /^(midnight|cardano)-(undeployed|preview|preprod|mainnet)$/;
// A Byron-era Cardano address (Base58, case kept): tools/addresses.py checked its CRC32 before it was added.
const BYRON = /^[1-9A-HJ-NP-Za-km-z]{40,200}$/;
const MIDNIGHT_KINDS = { unshielded: UnshieldedAddress, shielded: ShieldedAddress, dust: DustAddress } as const;
const FROM = new Set(['typed', 'phrase', 'hot']);

type Book = { version: 1; entries: Record<string, Record<string, Record<string, { address: string; added: string; from: string }>>> };

const fail = (msg: string, code = 2): never => {
  console.error(msg);
  process.exit(code);
};

/** Every entry well formed, and every Midnight address one the SDK decodes for its own network and kind. */
const checkBook = (value: unknown): Book => {
  const v = value as Book;
  if (typeof v !== 'object' || v === null || v.version !== 1 || typeof v.entries !== 'object' || v.entries === null || Array.isArray(v.entries)) {
    throw new BookError('The address book must be {"version": 1, "entries": {...}}.');
  }
  for (const [name, places] of Object.entries(v.entries)) {
    if (!NAME.test(name)) throw new BookError(`"${name.slice(0, 40)}" is not a name the book takes.`);
    if (typeof places !== 'object' || places === null || Object.keys(places).length === 0) throw new BookError(`${name}: no addresses.`);
    for (const [place, kinds] of Object.entries(places)) {
      const m = PLACE.exec(place);
      if (!m) throw new BookError(`${name}: "${place.slice(0, 40)}" is not a chain and network.`);
      if (typeof kinds !== 'object' || kinds === null) throw new BookError(`${name} ${place}: malformed.`);
      for (const [kind, item] of Object.entries(kinds)) {
        if (typeof item !== 'object' || item === null || typeof item.address !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(String(item.added)) || !FROM.has(item.from)) {
          throw new BookError(`${name} ${place} ${kind}: malformed.`);
        }
        if (m[1] === 'midnight') {
          const codec = MIDNIGHT_KINDS[kind as keyof typeof MIDNIGHT_KINDS];
          if (!codec) throw new BookError(`${name} ${place}: "${kind.slice(0, 20)}" is not a Midnight address kind.`);
          try {
            MidnightBech32m.parse(item.address).decode(codec, m[2]);
          } catch (e) {
            throw new BookError(`${name} ${place} ${kind}: not a valid ${kind} address for ${m[2]} (${(e as Error).message}).`);
          }
        } else if (kind !== 'address' || !(/^addr(_test)?1[02-9ac-hj-np-z]{50,200}$/.test(item.address) || BYRON.test(item.address))) {
          throw new BookError(`${name} ${place}: not a Cardano payment address.`);
        }
      }
    }
  }
  return v;
};

const bookPath = (): string => flag('--book') ?? 'address-book.enc';

/** Replace `path` whole: a new file beside it, flushed, then renamed over it. */
const replaceWhole = (path: string, text: string): void => {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    unlinkSync(tmp);
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, path);
};

try {
  if (command === 'read') {
    const path = bookPath();
    if (!existsSync(path)) {
      console.log(`BOOK ${JSON.stringify({ version: 1, entries: {} })}`);
      console.log(`No ${path} yet: an empty book.`);
      process.exit(0);
    }
    const text = readFileSync(path, 'utf8');
    const master = readSeed('COLD');
    let plain: Buffer;
    try {
      plain = openBook(master, text);
    } finally {
      master.fill(0);
    }
    const book = checkBook(JSON.parse(plain.toString('utf8')));
    console.log(`BOOK ${JSON.stringify(book)}`);
  } else if (command === 'write') {
    const path = bookPath();
    const input = readFileSync(0); // the new book, before the seed is read
    let book: Book;
    try {
      book = checkBook(JSON.parse(input.toString('utf8')));
    } catch (e) {
      throw e instanceof BookError ? e : new BookError('The new book on stdin is not JSON.');
    }
    const master = readSeed('COLD');
    try {
      if (existsSync(path)) openBook(master, readFileSync(path, 'utf8')); // never write over another wallet's book
      replaceWhole(path, sealBook(master, Buffer.from(JSON.stringify(book), 'utf8')));
    } finally {
      master.fill(0);
    }
    console.log(`Wrote ${path}: ${Object.keys(book.entries).length} name(s), sealed with this wallet's key.`);
  } else if (command === 'derive') {
    // Addresses only: no network is contacted and nothing is spent, so every network can be worked out in one run.
    const { WalletSeeds, createKeystore } = await import('@midnightntwrk/wallet-sdk');
    const ledgerV9 = await import('@midnightntwrk/wallet-sdk/ledger/v9');
    const networks = (flag('--networks') ?? '').split(',');
    if (!networks.length || networks.some((n) => !/^(undeployed|preview|preprod|mainnet)$/.test(n))) {
      fail('derive: --networks takes a comma-separated list of undeployed, preview, preprod, mainnet.');
    }
    delete process.env.COLD_MNEMONIC; // not this wallet's: only RECIPIENT_* is used here
    delete process.env.COLD_SEED;
    delete process.env.COLD_PASSPHRASE;
    // The Cardano address comes from the phrase's entropy, not the seed: kept aside before readSeed wipes the names.
    const phrase = process.env.RECIPIENT_MNEMONIC?.trim().toLowerCase().split(/\s+/).join(' ');
    const cardanoSkipped = !phrase
      ? 'RECIPIENT_SEED is a seed, not a phrase: a Cardano address needs the phrase'
      : process.env.RECIPIENT_PASSPHRASE
        ? 'RECIPIENT_PASSPHRASE is set: it is the Midnight wallet\'s passphrase, and the Cardano wallet of this phrase may have another (a 25th word) or none, so its Cardano address is not derived'
        : undefined;
    const master = readSeed('RECIPIENT');
    const seeds = WalletSeeds.fromMasterSeed(master);
    master.fill(0);
    const zswap = ledgerV9.ZswapSecretKeys.fromSeed(seeds.shielded);
    const dustKey = ledgerV9.DustSecretKey.fromSeed(seeds.dust);
    const out: Record<string, { unshielded: string; shielded: string; dust: string; cardano?: string }> = {};
    for (const network of networks) {
      const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, network as Parameters<typeof createKeystore>[1]);
      out[network] = {
        unshielded: keystore.getBech32Address().asString(),
        shielded: MidnightBech32m.encode(
          network,
          new ShieldedAddress(ShieldedCoinPublicKey.fromHexString(zswap.coinPublicKey), ShieldedEncryptionPublicKey.fromHexString(zswap.encryptionPublicKey)),
        ).asString(),
        dust: String(DustAddress.encodePublicKey(network, dustKey.publicKey)),
      };
    }
    const cardanoNets = networks.filter((n) => n === 'preprod' || n === 'mainnet');
    if (!cardanoSkipped && phrase && cardanoNets.length) {
      const { default: CSL } = await import('@emurgo/cardano-serialization-lib-nodejs');
      const { mnemonicToEntropy } = await import('@scure/bip39');
      const { wordlist } = await import('@scure/bip39/wordlists/english.js');
      const { deriveCardanoAccount } = await import('./cardano.js');
      const entropy = mnemonicToEntropy(phrase, wordlist); // the phrase was checked by readSeed above
      for (const network of cardanoNets) {
        const account = deriveCardanoAccount(CSL, entropy, network === 'mainnet');
        out[network].cardano = account.address;
        account.paymentKey.free();
      }
      entropy.fill(0);
    }
    zswap.clear();
    dustKey.clear();
    seeds.shielded.fill(0);
    seeds.unshielded.fill(0);
    seeds.dust.fill(0);
    console.log(`DERIVED ${JSON.stringify(cardanoSkipped && cardanoNets.length ? { ...out, cardanoSkipped } : out)}`);
  } else {
    fail('Usage: cold-address-book read|write [--book address-book.enc] | derive --networks preview,preprod,mainnet');
  }
  process.exit(0);
} catch (e) {
  fail(e instanceof BookError ? e.message : `cold-address-book: ${(e as Error).message}`, e instanceof BookError ? 3 : 2);
}
