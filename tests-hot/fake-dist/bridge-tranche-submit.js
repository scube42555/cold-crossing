// Stand-in for dist/bridge-tranche-submit.js in the optical link tests: no Demeter. --check prints the line the hot
// helper looks for (FAKE_TRANCHE_BAD: a bad signature instead); the run (--yes) writes a marker beside its log.
import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
console.log(`ARGS ${JSON.stringify(args)}`);
console.log(`Hot share in the environment: ${process.env.BRIDGE_HOT_MNEMONIC ? 'yes' : 'no'}`);
const t = JSON.parse(readFileSync(args[0], 'utf8'));
if (process.env.FAKE_TRANCHE_BAD) {
  console.error('Payout 1: A payout signature does not verify against this transaction. Nothing was submitted.');
  process.exit(1);
}
console.log(`Tranche:  ${args[0]}, ${t.payouts.length} payout(s) held for later; both shares' signatures verify.`);
if (args.includes('--check')) {
  console.log('Checked; nothing was submitted (--check).');
  process.exit(0);
}
writeFileSync('fake-tranche-running', args.includes('--yes') ? 'yes' : 'no');
console.log('Tranche done: 2 paid now, 0 paid before, 0 missed, 0 failed.');
