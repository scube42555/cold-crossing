// Stand-in for dist/bridge-scan.js in the optical link tests: no Demeter.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
console.log(`ARGS ${JSON.stringify(args)}`);
writeFileSync(args[args.indexOf('--out') + 1], JSON.stringify({ kind: 'bridge-pending', version: 1, locks: [] }) + '\n');
console.log('Locks not yet minted: 1');
