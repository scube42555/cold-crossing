// Stand-in for dist/bridge-operator.js in the optical link tests: the operator's public values, fixed (another set with
// FAKE_OPERATOR_OTHER, or per bridge number), only when BRIDGE_OPERATOR_MNEMONIC is set.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (!process.env.BRIDGE_OPERATOR_MNEMONIC) process.exit(2);
// Bridge N (--index, as the real script) has commitment N as one repeated byte; bridge 0 keeps '11'.
const index = args.includes('--index') ? Number(args[args.indexOf('--index') + 1]) : 0;
const n = process.env.FAKE_OPERATOR_OTHER ? '99' : index === 0 ? '11' : index.toString(16).padStart(2, '0');
const pub = { kind: 'bridge-operator', version: 1, bridgeIndex: index, operatorCommitmentHex: n.repeat(32), encryptionPublicKeyHex: '22'.repeat(32), coldShareKeyHashHex: '33'.repeat(28) };
writeFileSync(args[args.indexOf('--out') + 1] ?? 'bridge-operator.json', JSON.stringify(pub, null, 2) + '\n');
console.log(`Operator commitment:   ${pub.operatorCommitmentHex}`);
