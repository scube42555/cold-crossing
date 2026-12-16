// Stand-in for dist/bridge-mint.js in the optical link tests (see _cold-step.js).
import { flag, step } from './_cold-step.js';

// FAKE_NOT_PENDING: a lock id the real script would find minted already (exit 3, as bridge-mint --lock).
if (flag('--lock') && flag('--lock') === process.env.FAKE_NOT_PENDING) {
  console.error(`Lock ${flag('--lock')} is not waiting to be minted. Nothing was built.`);
  process.exit(3);
}

await step({ name: 'bridge-mint', secret: 'BRIDGE_OPERATOR_MNEMONIC', kinds: { '--config': 'bridge-config', '--pending': 'bridge-pending', '--feed': 'wnight-contract-feed' },
  word: 'MINT', question: 'Mint 10 tUSDM to mn_shield-addr_preview1stand-in.', write: () => 'ab'.repeat(64) });
