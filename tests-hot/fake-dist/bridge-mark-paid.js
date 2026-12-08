// Stand-in for dist/bridge-mark-paid.js in the optical link tests (see _cold-step.js).
import { step } from './_cold-step.js';

await step({ name: 'bridge-mark-paid', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--input': 'bridge-payout-input', '--feed': 'wnight-contract-feed' },
  word: 'MARK', question: 'Mark the burn as paid.', write: () => 'ab'.repeat(64) });
