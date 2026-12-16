// Stand-in for dist/bridge-plan.js in the optical link tests: no keys. The plan comes from FAKE_PLAN (JSON; default
// one mint, no payout, no mark); FAKE_BOOKS_OFF makes the books not balance (exit 4, as the real script).
import { writeFileSync } from 'node:fs';
import { args, checkKinds, flag, log } from './_cold-step.js';

log('bridge-plan');
console.log(`ARGS ${JSON.stringify(args)}`);
if (process.env.MIDNIGHT_NETWORK !== 'preview') {
  console.error('The bridge is on Midnight Preview: set MIDNIGHT_NETWORK=preview.');
  process.exit(1);
}
if (!process.env.BRIDGE_OPERATOR_MNEMONIC) {
  console.error('BRIDGE_OPERATOR_MNEMONIC is not set.');
  process.exit(1);
}
checkKinds({ '--config': 'bridge-config', '--pending': 'bridge-pending', '--input': 'bridge-payout-input', '--feed': 'wnight-contract-feed' });
const lists = process.env.FAKE_PLAN ? JSON.parse(process.env.FAKE_PLAN) : { mints: [{ lock: `${'aa'.repeat(32)}#0`, amount: '10000000' }], payouts: [], marks: [] };
const balanced = !process.env.FAKE_BOOKS_OFF;
const plan = { kind: 'bridge-settle-plan', version: 1, ...lists, books: { held: '1', outstanding: '1', pendingMints: '0', pendingPayouts: '0', balanced } };
writeFileSync(flag('--out'), JSON.stringify(plan, null, 2) + '\n');
console.log(`To mint:   ${plan.mints.length} lock(s)`);
console.log(`To pay:    ${plan.payouts.length} burn(s)`);
console.log(`To mark:   ${plan.marks.length} burn(s) paid on Cardano`);
console.log(balanced ? 'Books:     balanced.' : 'Books:     NOT balanced: 1 tUSDM more held than accounted for.');
process.exit(balanced ? 0 : 4);
