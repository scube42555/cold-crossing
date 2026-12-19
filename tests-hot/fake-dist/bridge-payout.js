// Stand-in for dist/bridge-payout.js in the optical link tests (see _cold-step.js).
import { step } from './_cold-step.js';
import { appendFileSync } from 'node:fs';

// The address book's names the helper passed (display only), for the tests to see.
if (process.env.FAKE_NAMES_LOG) appendFileSync(process.env.FAKE_NAMES_LOG, `${process.env.BOOK_NAMES ?? '-'}\n`);

await step({ name: 'bridge-payout', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--input': 'bridge-payout-input', '--feed': 'wnight-contract-feed' },
  word: 'PAY', question: 'Pay 10 tUSDM to addr_test1stand-in.',
  write: () => JSON.stringify({ kind: 'bridge-payout', version: 1, network: 'preprod', txHex: 'ab'.repeat(40), coldWitnessHex: 'cd'.repeat(50) }) + '\n' });
