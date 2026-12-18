// Stand-in for dist/cold-transfer.js in the optical link tests: no wallet, no key. It checks its arguments, prints a
// summary and asks the same question on the same stream; only SEND writes the "transaction".
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const [to, amount, snapshot, out] = process.argv.slice(2);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, `${JSON.stringify(process.argv.slice(2))}\n`);  // what the helper passed
console.log(`Cold secret in the environment: ${process.env.COLD_MNEMONIC ? 'yes' : 'no'}`);
const snap = JSON.parse(readFileSync(snapshot, 'utf8'));
console.log(`From: ${snap.publicKey.address}`);
console.log(`To: ${to}  Amount: ${amount}`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the recipient and amount above. Type SEND to sign: ');
rl.close();
if (answer.trim() !== 'SEND') {
  console.log('Cancelled. Nothing was signed.');
  process.exit(1);
}
writeFileSync(out, 'ab'.repeat(3000) + '\n', { mode: 0o600 });
console.log(`Wrote ${out}.`);
process.exit(0);
