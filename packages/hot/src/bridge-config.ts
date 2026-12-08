// Hot: the bridge's configuration for Cardano preprod ↔ Midnight preview (BRIDGE-DESIGN.md phase B3, step b).
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-config.js --asset <Cardano unit: policy id + asset name hex> [--operator bridge-operator.json] [--out bridge-config.json]
// Combines the operator's public file (from the cold machine) with the hot share (from the second phrase, kept here)
// into the 2-of-2 lock address, and fixes the token and the sizes (1, 10 and 100 tUSDM). Writes bridge-config.json:
// public values only. The Midnight contract's address is added when it is deployed (step c).
import { readFileSync, writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { type OperatorPublic, cardanoAssetId, deriveHotShare, lockScript } from './bridgeops.js';
import { assetNameText } from './cardano.js';
import { sha256hex } from './mqr.js';

/** The bridge's sizes, in the token's smallest units (tUSDM: 6 decimals assumed): 1, 10 and 100 tUSDM. */
export const BRIDGE_SIZES = ['1000000', '10000000', '100000000'] as const;

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const asset = flag('asset');
const operatorFile = flag('operator') ?? 'bridge-operator.json';
const out = flag('out') ?? 'bridge-config.json';
if (!asset) {
  console.error('Usage: node dist/bridge-config.js --asset <policy id + asset name hex> [--operator bridge-operator.json] [--out bridge-config.json]');
  console.error('       (cardano-balance lists the full units of the tokens an address holds)');
  process.exit(2);
}
let assetId: Uint8Array;
try {
  assetId = cardanoAssetId(asset);
} catch (e) {
  console.error(`--asset ${asset}: ${e instanceof Error ? e.message : String(e)}`);
  console.error('Give the token\'s full unit, as cardano-balance lists it under "Tokens (full units ...)".');
  process.exit(2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC');
  process.exit(2);
}
const op = JSON.parse(readFileSync(operatorFile, 'utf8')) as OperatorPublic;
if (op.kind !== 'bridge-operator' || op.version !== 1 || !/^[0-9a-f]{64}$/.test(op.operatorCommitmentHex) || !/^[0-9a-f]{64}$/.test(op.encryptionPublicKeyHex) || !/^[0-9a-f]{56}$/.test(op.coldShareKeyHashHex)) {
  console.error(`${operatorFile} is not a bridge-operator file (version 1) from cold:bridge-operator.`);
  process.exit(2);
}
const hot = deriveHotShare(CSL, phrase);
const lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShareKeyHashHex);
const config = {
  kind: 'bridge-config',
  version: 1,
  cardano: { network: 'preprod', asset, lockAddress: lock.address, lockScriptHex: lock.scriptHex, hotShareKeyHashHex: hot.paymentKeyHashHex, coldShareKeyHashHex: op.coldShareKeyHashHex },
  midnight: { network: 'preview', contractAddress: null as string | null },
  operator: { commitmentHex: op.operatorCommitmentHex, encryptionPublicKeyHex: op.encryptionPublicKeyHex },
  cardanoAssetIdHex: Buffer.from(assetId).toString('hex'),
  sizes: [...BRIDGE_SIZES],
};
const text = JSON.stringify(config, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Token:         ${asset.slice(0, 16)}….${assetNameText(asset.slice(56))}`);
console.log(`Sizes:         ${BRIDGE_SIZES.join(', ')} units`);
console.log(`Lock address:  ${lock.address}  (needs the hot share ${hot.paymentKeyHashHex.slice(0, 12)}… and the cold share ${op.coldShareKeyHashHex.slice(0, 12)}…)`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): public values only.`);
