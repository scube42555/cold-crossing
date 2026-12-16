// Stand-in for dist/bridge-mark-paid.js in the optical link tests (see _cold-step.js).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { step } from './_cold-step.js';

// FAKE_MARKS_LEFT: a file with how many burns are paid but not marked; at 0 the real script prints this and exits 0
// without writing tx.hex.
const left = process.env.FAKE_MARKS_LEFT;
if (left && existsSync(left)) {
  const n = Number(readFileSync(left, 'utf8'));
  if (n <= 0) {
    console.log('Nothing to mark: no burn still waiting in the contract has a payout on Cardano in this payout input.');
    process.exit(0);
  }
  writeFileSync(left, String(n - 1));
}

await step({ name: 'bridge-mark-paid', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--input': 'bridge-payout-input', '--feed': 'wnight-contract-feed' },
  word: 'MARK', question: 'Mark the burn as paid.', write: () => 'ab'.repeat(64) });
