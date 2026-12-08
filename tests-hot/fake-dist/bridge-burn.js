// Stand-in for dist/bridge-burn.js in the optical link tests (see _cold-step.js).
import { args, step } from './_cold-step.js';

await step({ name: 'bridge-burn', secret: 'COLD_MNEMONIC', kinds: { '--config': 'bridge-config', '--feed': 'wnight-contract-feed', '--zswap-feed': 'midnight-zswap-feed' },
  word: 'BURN', question: `Burn ${args[0]} tUSDM, paid to ${args[1]}.`, write: () => 'ab'.repeat(64) });
