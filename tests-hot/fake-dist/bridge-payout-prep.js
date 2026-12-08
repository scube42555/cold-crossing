// Stand-in for dist/bridge-payout-prep.js in the optical link tests: no Demeter. Needs the hot share, as the real one.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
console.log(`ARGS ${JSON.stringify(args)}`);
if (!process.env.BRIDGE_HOT_MNEMONIC) {
  console.error('BRIDGE_HOT_MNEMONIC is not set.');
  process.exit(2);
}
writeFileSync(args[args.indexOf('--out') + 1], JSON.stringify({ kind: 'bridge-payout-input', version: 1, feeAddress: 'addr_test1stand-in' }) + '\n');
console.log('Wrote the payout input.');
