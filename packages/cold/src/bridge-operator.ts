// Cold: the bridge operator's public information, from the operator recovery phrase (BRIDGE-DESIGN.md phase B3, step b).
// Offline.
//   read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC
//   node dist/bridge-operator.js [--out bridge-operator.json]
// The phrase is the operator's own (not a wallet's): it gives the mint secret, the lock-key salt, the encryption key and
// the lock address's cold share (core/bridgeops.ts). Writes only public values: the commitment to the mint secret, the
// encryption public key and the cold share's key hash. Take the file to the hot machine.
import { writeFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveOperatorKeys, operatorPublic } from './bridgeops.js';
import { sha256hex } from './mqr.js';

const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1]! : 'bridge-operator.json';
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
const pub = operatorPublic(deriveOperatorKeys(CSL, phrase));
const text = JSON.stringify(pub, null, 2) + '\n';
writeFileSync(out, text);
console.log(`Operator commitment:   ${pub.operatorCommitmentHex}`);
console.log(`Encryption public key: ${pub.encryptionPublicKeyHex}`);
console.log(`Cold share key hash:   ${pub.coldShareKeyHashHex}`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): public values only. Take it to the hot machine.`);
