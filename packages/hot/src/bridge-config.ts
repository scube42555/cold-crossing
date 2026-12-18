// Hot: the bridge's configuration (BRIDGE-DESIGN.md phase B3, step b): Cardano preprod ↔ Midnight preview unless
// --cardano mainnet (then Midnight mainnet; needs ALLOW_MAINNET=1) or --midnight preprod.
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-config.js --asset <Cardano unit: policy id + asset name hex, or lovelace for ADA itself>
//        [--sizes a,b,c (smallest units)] [--cardano preprod|mainnet] [--midnight preview|preprod|mainnet]
//        [--operator bridge-operator.json] [--out bridge-config.json]
// Combines the operator's public file (from the cold machine, for one bridge number) with the hot share of the same
// number (from the second phrase, kept here) into the 2-of-2 lock address, and fixes the token and the sizes (default
// 1, 10 and 100 of a token; 5, 50 and 500 ADA for an ADA bridge). The contract is deployed for both and cannot change
// them afterwards. Writes bridge-config.json: public values only. The Midnight contract's address is added when it is
// deployed (step c); then hot:bridge-register records the bridge on Cardano, so bridge-discover can rebuild this file.
import { readFileSync, writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeConfigOf, cardanoAssetId, checkOperatorPublic, checkSizes, deriveHotShare, lockScript } from './bridgeops.js';
import { ADA_SIZES, TOKEN_SIZES, isAda, sizeLabels, unitName } from './bridgeunit.js';
import { assetNameText } from './cardano.js';
import { sha256hex } from './mqr.js';
import { netsOfFlags } from './bridgenetcli.js';

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const asset = flag('asset');
const operatorFile = flag('operator') ?? 'bridge-operator.json';
const out = flag('out') ?? 'bridge-config.json';
const nets = netsOfFlags();
if (!asset) {
  console.error('Usage: node dist/bridge-config.js --asset <policy id + asset name hex | lovelace> [--sizes a,b,c] [--cardano preprod|mainnet] [--midnight ...] [--operator bridge-operator.json] [--out bridge-config.json]');
  console.error('       (cardano-balance lists the full units of the tokens an address holds; lovelace bridges ADA itself)');
  process.exit(2);
}
try {
  cardanoAssetId(asset);
} catch (e) {
  console.error(`--asset ${asset}: ${e instanceof Error ? e.message : String(e)}`);
  console.error('Give the token\'s full unit, as cardano-balance lists it under "Tokens (full units ...)".');
  process.exit(2);
}
const sizesText = flag('sizes');
let sizes: string[];
try {
  sizes = checkSizes(sizesText ? sizesText.split(',') : [...(isAda(asset) ? ADA_SIZES : TOKEN_SIZES)], asset);
} catch (e) {
  console.error(`--sizes: ${e instanceof Error ? e.message : String(e)} Give three, in the smallest unit, for example 5000000,50000000,500000000.`);
  process.exit(2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC');
  process.exit(2);
}
let op: ReturnType<typeof checkOperatorPublic>;
try {
  op = checkOperatorPublic(JSON.parse(readFileSync(operatorFile, 'utf8')), operatorFile);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
const hot = deriveHotShare(CSL, phrase, op.bridgeIndex, nets.cardano);
const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShareKeyHashHex, nets.cardano);
const config = bridgeConfigOf(op, hot.paymentKeyHashHex, lock, asset, sizes, null, nets);
const text = JSON.stringify(config, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Network:       ${nets.label}`);
console.log(`Bridge:        ${op.bridgeIndex}`);
console.log(isAda(asset) ? 'Bridged:       ADA itself (lovelace)' : `Token:         ${asset.slice(0, 16)}….${assetNameText(asset.slice(56))}`);
console.log(`Sizes:         ${sizeLabels(sizes).join(', ')} ${unitName(asset)}  (${sizes.join(', ')} smallest units)`);
console.log(`Lock address:  ${lock.address}  (needs the hot share ${hot.paymentKeyHashHex.slice(0, 12)}… and the cold share ${op.coldShareKeyHashHex.slice(0, 12)}…)`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): public values only.`);
