// Hot: build a bridge lock (BRIDGE-DESIGN.md phase B3, step d): one fixed size of the bridged token from your Cardano
// preprod address to the bridge's lock address, with the Midnight Preview shielded address to mint to sealed to the
// operator as metadata (label 8545). The cold machine signs it with cold:cardano-sign, then hot:cardano-submit.
//   node dist/bridge-lock.js --from <addr_test1...> --size 1|10|100 --to-shielded <mn_shield-addr_preview1...>
//                            [--config bridge-config.json] [--valid-min 120] [--out cardano-unsigned.json] [--sealed <hex>]
// --sealed: the destination already sealed by the cold machine (bridge-seal, the optical `lock` goal), used as it is, so
// that the cold side can check the lock carries the destination it sealed (cardano-sign --expect-sealed).
// The seal uses only the operator's public key, so the cold signer cannot read it back. The operator decrypts it when
// minting, on the cold machine, and shows the address to mint to: check it there.
import { readFileSync, writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { MidnightBech32m, ShieldedAddress } from '@midnightntwrk/wallet-sdk';
import { BRIDGE_METADATA_LABEL, destinationPayload, lockMetadata, sealToOperator } from './bridgeops.js';
import { type CardanoParams, buildTransfer, describeUnsigned } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { sha256hex } from './mqr.js';
import { isAda, sizeLabels, unitName } from './bridgeunit.js';
import { netsOfConfig } from './bridgenetcli.js';

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const usage = 'Usage: node dist/bridge-lock.js --from <Cardano address> --size <one of the bridge sizes, e.g. 1|10|100> --to-shielded <Midnight shielded address> [--config bridge-config.json] [--valid-min 120] [--out file]';
const from = flag('from');
const size = flag('size');
const toShielded = flag('to-shielded');
const configFile = flag('config') ?? 'bridge-config.json';
const validMin = Number(flag('valid-min') ?? '120');
const out = flag('out') ?? 'cardano-unsigned.json';
const sealedHex = flag('sealed');
if (!from || !/^addr(?:_test)?1[0-9a-z]+$/.test(from) || !size || !toShielded || !(validMin >= 5 && validMin <= 1440)) {
  console.error(usage);
  process.exit(2);
}
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config.kind !== 'bridge-config' || config.version !== 1 || !config.midnight?.contractAddress) {
  console.error(`${configFile} is not a bridge-config file with a deployed contract (hot:bridge-config, then npm run bridge:deploy).`);
  process.exit(2);
}
const labels = sizeLabels(config.sizes);
const sizeIndex = labels.indexOf(size);
if (sizeIndex < 0) {
  console.error(`--size must be ${labels.join(', ')} (${unitName(config.cardano.asset)}): the bridge only takes its fixed sizes.`);
  process.exit(2);
}
const quantity = BigInt(config.sizes[sizeIndex]);
let destination: Uint8Array;
try {
  const addr = ShieldedAddress.codec.decode(nets.midnight, MidnightBech32m.parse(toShielded.trim()));
  destination = destinationPayload(Buffer.from(addr.coinPublicKey.data).toString('hex'), Buffer.from(addr.encryptionPublicKey.data).toString('hex'));
} catch (e) {
  console.error(`--to-shielded: not a Midnight ${nets.midnight} shielded address: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
if (sealedHex !== undefined && !/^(?:[0-9a-f]{2}){128}$/.test(sealedHex)) {
  console.error('--sealed: 128 bytes of hex (from bridge-seal on the cold machine).');
  process.exit(2);
}
const sealed = sealedHex
  ? Uint8Array.from(Buffer.from(sealedHex, 'hex'))
  : sealToOperator(Uint8Array.from(Buffer.from(config.operator.encryptionPublicKeyHex, 'hex')), destination);

const d = demeter(nets.cardano);
const [params, t, utxos] = await Promise.all([d.get<CardanoParams>('/epochs/latest/parameters'), tip(d), utxosAt(d, from)]);
const u = buildTransfer(CSL, {
  params,
  utxos,
  from,
  to: config.cardano.lockAddress,
  // An ADA bridge: the lock coin is exactly the size in ADA alone (the wallet's change takes the rest and the fee).
  ...(isAda(config.cardano.asset) ? { lovelace: quantity } : { assets: [{ unit: config.cardano.asset, quantity }] }),
  metadata: { label: BRIDGE_METADATA_LABEL, value: lockMetadata(sealed) },
  ttlSlot: t.slot + validMin * 60,
  network: nets.cardano, // the bridge's own Cardano network (it was left to the preprod default before 2026-12-19)
});
const text = JSON.stringify(u, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Bridge lock: ${size} ${unitName(config.cardano.asset)} to the lock address ${config.cardano.lockAddress}`);
console.log(`Mint to:     ${toShielded}  (sealed to the operator${sealedHex ? ' by the cold machine' : ''}; shown again when the operator mints)`);
for (const l of describeUnsigned(CSL, u)) console.log(l);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...). Sign it with cold:cardano-sign, submit with hot:cardano-submit.`);
