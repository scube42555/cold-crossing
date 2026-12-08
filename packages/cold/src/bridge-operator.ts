// Cold: the bridge operator's public information, from the operator recovery phrase (BRIDGE-DESIGN.md phase B3, step b).
// Offline.
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-operator.js [--index N] [--out bridge-operator.json]     one bridge (N = 0 unless given)
//   node dist/bridge-operator.js --count K [--out bridge-operators.json]      bridges 0 to K-1, for hot:bridge-discover
// The phrase is the operator's own (not a wallet's): for each bridge number it gives the mint secret, the lock-key salt,
// the encryption key and the lock address's cold share (core/bridgeops.ts). Writes only public values: the commitment
// to the mint secret, the encryption public key and the cold share's key hash. Take the file to the hot machine.
// A new bridge takes the next unused number; if the numbers are lost, write the list with --count and let
// hot:bridge-discover find which are in use.
import { writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { MAX_BRIDGE_INDEX, type OperatorPublicList, deriveOperatorKeys, operatorPublic } from './bridgeops.js';
import { sha256hex } from './mqr.js';

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const number = (name: string, text: string | undefined, min: number, max: number): number | undefined => {
  if (text === undefined) return undefined;
  if (!/^\d{1,4}$/.test(text) || Number(text) < min || Number(text) > max) {
    console.error(`--${name} is a whole number from ${min} to ${max}.`);
    process.exit(2);
  }
  return Number(text);
};
const index = number('index', flag('index'), 0, MAX_BRIDGE_INDEX);
const count = number('count', flag('count'), 1, MAX_BRIDGE_INDEX + 1);
if (index !== undefined && count !== undefined) {
  console.error('Give --index (one bridge) or --count (the list for bridge-discover), not both.');
  process.exit(2);
}
const out = flag('out') ?? (count !== undefined ? 'bridge-operators.json' : 'bridge-operator.json');
const phrase = process.env.BRIDGE_OPERATOR_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_OPERATOR_MNEMONIC;
if (!phrase) {
  console.error('BRIDGE_OPERATOR_MNEMONIC is not set. Set it with: read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC');
  process.exit(2);
}
if (!validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_OPERATOR_MNEMONIC is not a valid recovery phrase (a word or the checksum is wrong).');
  process.exit(2);
}

let text: string;
if (count !== undefined) {
  const list: OperatorPublicList = { kind: 'bridge-operators', version: 1, operators: [] };
  for (let n = 0; n < count; n++) list.operators.push(operatorPublic(deriveOperatorKeys(CSL, phrase, n), n));
  text = JSON.stringify(list, null, 2) + '\n';
  writeFileSync(out, text);
  console.log(`Bridges 0 to ${count - 1}: the public values of each (commitment, encryption key, cold share).`);
  console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): public values only.`);
  console.log('Take it to the hot machine for hot:bridge-discover (QR kind boperators).');
} else {
  const n = index ?? 0;
  const pub = operatorPublic(deriveOperatorKeys(CSL, phrase, n), n);
  text = JSON.stringify(pub, null, 2) + '\n';
  writeFileSync(out, text);
  console.log(`Bridge:                ${n}`);
  console.log(`Operator commitment:   ${pub.operatorCommitmentHex}`);
  console.log(`Encryption public key: ${pub.encryptionPublicKeyHex}`);
  console.log(`Cold share key hash:   ${pub.coldShareKeyHashHex}`);
  console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): public values only. Take it to the hot machine.`);
}
