// Stand-in for dist/bridge-lock.js in the hot page tests: no Demeter. Prints its arguments and writes the unsigned file.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
console.log(`ARGS ${JSON.stringify(args)}`);
const out = args[args.indexOf('--out') + 1] ?? 'cardano-unsigned.json';
writeFileSync(out, '{"kind":"cardano-unsigned","stand-in":true}\n');
console.log(`Wrote ${out}.`);
process.exit(0);
