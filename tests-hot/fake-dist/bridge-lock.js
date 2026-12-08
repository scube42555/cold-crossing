// Stand-in for dist/bridge-lock.js in the hot page and optical link tests: no Demeter. Prints its arguments and writes
// an unsigned file that records them (FAKE_SEALED, if set, puts another seal in it, as a hostile hot machine would).
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
console.log(`ARGS ${JSON.stringify(args)}`);
const out = flag('--out') ?? 'cardano-unsigned.json';
const fake = { from: flag('--from'), lock: true, size: flag('--size'), sealed: process.env.FAKE_SEALED ?? flag('--sealed') };
writeFileSync(out, JSON.stringify({ kind: 'cardano-unsigned', network: 'preprod', 'stand-in': true, fake }) + '\n');
console.log(`Wrote ${out}.`);
process.exit(0);
