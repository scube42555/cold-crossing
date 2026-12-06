// Stand-in for dist/cold-deposit.js in the optical link tests: no key, no prover. Reads the files it is given and asks the
// same question on the same stream; only SEND writes the "transaction".
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const argv = process.argv.slice(2);
const flag = (n) => argv[argv.indexOf(n) + 1];
console.log(`ARGS ${JSON.stringify(argv)}`);
writeFileSync('fake-cold-args.json', JSON.stringify(argv)); // for the tests: the arguments the helper gave
for (const f of ['--feed', '--snapshot', '--zswap-feed']) if (argv.includes(f)) console.log(`${f}: kind ${JSON.parse(readFileSync(flag(f), 'utf8')).kind ?? 'snapshot'}`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount above. Type SEND to build, prove and sign: ');
rl.close();
if (answer.trim() !== 'SEND') {
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}
writeFileSync(flag('--out'), 'ef'.repeat(5000) + '\n', { mode: 0o600 });
console.log('Proved.');
process.exit(0);
