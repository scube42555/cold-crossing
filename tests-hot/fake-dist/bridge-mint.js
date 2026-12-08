// Stand-in for dist/bridge-mint.js in the optical link tests (see _cold-step.js).
import { step } from './_cold-step.js';

await step({ name: 'bridge-mint', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--pending': 'bridge-pending', '--feed': 'wnight-contract-feed' },
  word: 'MINT', question: 'Mint 10 tUSDM to mn_shield-addr_preview1stand-in.', write: () => 'ab'.repeat(64) });
