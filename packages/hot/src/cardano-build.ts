// Hot: build a plain ADA transfer on Cardano for the cold machine to sign (BRIDGE-DESIGN.md phase B2). The network is
// the addresses': preprod (addr_test1...) or mainnet (addr1..., with ALLOW_MAINNET=1); both must be of the same.
//   node dist/cardano-build.js --from <addr...> --to <addr...> --ada <amount> [--valid-min 120] [--out cardano-unsigned.json]
// Reads the sender's coins, the protocol parameters and the tip through Demeter; writes the unsigned transaction and
// the coins it spends. Holds no key and signs nothing.
import { writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { type CardanoParams, CARDANO_NETWORKS, buildTransfer, describeUnsigned, networkOfAddressText } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { sha256hex } from './mqr.js';

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const from = flag('from');
const to = flag('to');
const adaText = flag('ada');
const validMin = Number(flag('valid-min') ?? '120');
const out = flag('out') ?? 'cardano-unsigned.json';
let network: ReturnType<typeof networkOfAddressText>;
try {
  network = networkOfAddressText(from, process.env.ALLOW_MAINNET === '1');
  if (network && networkOfAddressText(to, process.env.ALLOW_MAINNET === '1') !== network) throw new Error('--from and --to are on different networks.');
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
if (!network || !from || !to || !adaText || !/^\d+(\.\d{1,6})?$/.test(adaText) || !(validMin >= 5 && validMin <= 1440)) {
  console.error('Usage: node dist/cardano-build.js --from <addr...> --to <addr...> --ada <amount> [--valid-min 5..1440] [--out file]   (addr_test1 preprod, addr1 mainnet)');
  process.exit(2);
}
const [whole, frac = ''] = adaText.split('.');
const lovelace = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
if (lovelace < 1_000_000n) {
  console.error('Send at least 1 ADA: an output below the minimum (about 1 ADA for a plain output) is refused by the chain.');
  process.exit(2);
}

const d = demeter(network);
const [params, t, utxos] = await Promise.all([d.get<CardanoParams>('/epochs/latest/parameters'), tip(d), utxosAt(d, from)]);
const u = buildTransfer(CSL, { params, utxos, from, to, lovelace, ttlSlot: t.slot + validMin * 60, network });
const text = JSON.stringify(u, null, 2) + '\n';
writeFileSync(out, text);
console.log(`${CARDANO_NETWORKS[network].label}, through Demeter (${d.host}); tip slot ${t.slot}.`);
for (const l of describeUnsigned(CSL, u)) console.log(l);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...). Take it to the cold machine (file or qr-send --kind cunsigned).`);
