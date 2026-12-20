// Hot: build a plain ADA transfer on Cardano for the cold machine to sign (BRIDGE-DESIGN.md phase B2). The network is
// the addresses': preprod (addr_test1...) or mainnet (addr1..., with ALLOW_MAINNET=1); both must be of the same. --to
// may also be a Byron-era wallet address (Base58, Ddz.../Ae2...), on the network its protocol magic names.
//   node dist/cardano-build.js --from <addr...> --to <addr...> --ada <amount> [--message <text>] [--valid-min 120] [--out cardano-unsigned.json]
// Reads the sender's coins, the protocol parameters and the tip through Demeter; writes the unsigned transaction and
// the coins it spends. Holds no key and signs nothing. --message: the transaction's CIP-20 message (label 674), which
// wallets and explorers show; public and permanent, at most 1024 bytes, split into 64-byte lines here.
// --encrypted-message <base64>: instead, a CIP-83 encrypted message the cold side made (cardano-message --encrypt); this
// machine never sees its text or passphrase, and puts the ciphertext in as it came.
import { writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { type CardanoParams, CARDANO_NETWORKS, buildTransfer, describeUnsigned, encryptedMessageMetadata, messageMetadata, networkOfAddressText } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { sha256hex } from './mqr.js';

// Each option takes the word after it, whatever it is: a message may itself look like an option.
const opts: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (!['--from', '--to', '--ada', '--message', '--encrypted-message', '--valid-min', '--out'].includes(a) || process.argv[i + 1] === undefined) {
    console.error(`${a}: not an option of cardano-build, or it has no value.`);
    process.exit(2);
  }
  opts[a.slice(2)] = process.argv[++i]!;
}
const flag = (name: string): string | undefined => opts[name];
const from = flag('from');
const to = flag('to');
const adaText = flag('ada');
const validMin = Number(flag('valid-min') ?? '120');
const out = flag('out') ?? 'cardano-unsigned.json';
let network: ReturnType<typeof networkOfAddressText>;
try {
  network = networkOfAddressText(from, process.env.ALLOW_MAINNET === '1');
  if (network && networkOfAddressText(to, process.env.ALLOW_MAINNET === '1', CSL) !== network) throw new Error('--from and --to are on different networks.');
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
if (!network || !from || !to || !adaText || !/^\d+(\.\d{1,6})?$/.test(adaText) || !(validMin >= 5 && validMin <= 1440)) {
  console.error('Usage: node dist/cardano-build.js --from <addr...> --to <addr...> --ada <amount> [--message <text> | --encrypted-message <base64>] [--valid-min 5..1440] [--out file]   (addr_test1 preprod, addr1 mainnet; --to may be a Byron Ddz.../Ae2...)');
  process.exit(2);
}
const [whole, frac = ''] = adaText.split('.');
const lovelace = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
if (lovelace < 1_000_000n) {
  console.error('Send at least 1 ADA: an output below the minimum (about 1 ADA for a plain output) is refused by the chain.');
  process.exit(2);
}

let metadata: ReturnType<typeof messageMetadata> | undefined;
if (opts.message !== undefined && opts['encrypted-message'] !== undefined) {
  console.error('--message or --encrypted-message, not both.');
  process.exit(2);
}
try {
  if (opts.message !== undefined) metadata = messageMetadata(opts.message);
  if (opts['encrypted-message'] !== undefined) metadata = encryptedMessageMetadata(opts['encrypted-message']);
} catch (e) {
  console.error(`${opts.message !== undefined ? '--message' : '--encrypted-message'}: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}

const d = demeter(network);
const [params, t, utxos] = await Promise.all([d.get<CardanoParams>('/epochs/latest/parameters'), tip(d), utxosAt(d, from)]);
let u: ReturnType<typeof buildTransfer>;
try {
  u = buildTransfer(CSL, { params, utxos, from, to, lovelace, metadata, ttlSlot: t.slot + validMin * 60, network });
} catch (e) {
  // On one line: the cold side shows the last line of what failed.
  console.error(`Not built: ${e instanceof Error ? e.message : String(e)}`.replace(/\s+/g, ' '));
  process.exit(1);
}
const text = JSON.stringify(u, null, 2) + '\n';
writeFileSync(out, text);
console.log(`${CARDANO_NETWORKS[network].label}, through Demeter (${d.host}); tip slot ${t.slot}.`);
for (const l of describeUnsigned(CSL, u)) console.log(l);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...). Take it to the cold machine (file or qr-send --kind cunsigned).`);
