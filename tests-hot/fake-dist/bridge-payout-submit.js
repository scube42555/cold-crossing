// Stand-in for the Cardano submit scripts in the hot page tests (cardano-submit, bridge-payout-submit): no Demeter. It
// asks the same question as the real ones, so the server's prompt detection and typed SUBMIT are tested against it.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
console.log(`Hot share in the environment: ${process.env.BRIDGE_HOT_MNEMONIC ? 'yes' : 'no'}`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Submit to Cardano preprod through Demeter (stand-in)? Type SUBMIT: ');
rl.close();
if (answer.trim() !== 'SUBMIT') {
  console.log('Cancelled. Nothing was submitted.');
  process.exit(1);
}
writeFileSync('fake-cardano-submitted', '');
console.log(`Submitted ${'cd'.repeat(32)}.`);
process.exit(0);
