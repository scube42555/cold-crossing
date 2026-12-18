// Stand-in for dist/bridge-tranche-pay.js in the optical link tests (see _cold-step.js). FAKE_TRANCHE_NONE: no burn
// waiting (exit 3, no file), as the real one.
import { writeFileSync } from 'node:fs';
import { args, log, step } from './_cold-step.js';

writeFileSync('fake-tranche-args.json', JSON.stringify(args));  // in the cold folder: what the helper passed

if (process.env.FAKE_TRANCHE_NONE) {
  log('bridge-tranche-pay');
  console.log(`ARGS ${JSON.stringify(args)}`);
  console.log('Nothing to pay.');
  process.exit(3);
}
const payout = (b) => ({ kind: 'bridge-payout', version: 1, burnIdHex: b.repeat(32), destination: 'addr_test1stand-in', amount: '1000000',
  txHex: 'ab'.repeat(40), bodyHashHex: 'ef'.repeat(32), coldWitnessHex: 'cd'.repeat(50) });
await step({ name: 'bridge-tranche-pay', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--input': 'bridge-payout-input', '--feed': 'wnight-contract-feed' },
  word: 'PAY', question: 'Two payouts held for later, to addr_test1stand-in.',
  write: () => JSON.stringify({ kind: 'bridge-tranche', version: 1, payouts: [payout('a1'), payout('b2')] }) + '\n' });
