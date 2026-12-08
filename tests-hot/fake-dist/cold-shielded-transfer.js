// Stand-in for dist/cold-shielded-transfer.js in the optical link tests: no key, no prover. Reads the feed it is given,
// asks the same question on the same stream; only SEND writes the "transaction". --address prints FAKE_SHIELDED if set.
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const argv = process.argv.slice(2);
if (argv.includes('--address')) {
  console.log(`Network:          ${process.env.MIDNIGHT_NETWORK}`);
  console.log(`Shielded address: ${process.env.FAKE_SHIELDED ?? `mn_shield-addr_preprod1${'s'.repeat(50)}`}`);
  process.exit(0);
}
const flag = (n) => argv[argv.indexOf(n) + 1];
console.log(`ARGS ${JSON.stringify(argv)}`);
const feed = JSON.parse(readFileSync(flag('--feed'), 'utf8'));
console.log(`Feed: ${feed.txs.length} transaction(s); to ${argv[0]}, amount ${argv[1]}, token ${flag('--token')}`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the recipient and amount above. Type SEND to build and prove: ');
rl.close();
if (answer.trim() !== 'SEND') {
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}
writeFileSync(flag('--out'), 'cd'.repeat(4000) + '\n', { mode: 0o600 });
console.log('Proved.');
process.exit(0);
