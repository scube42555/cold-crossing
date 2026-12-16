// The operator's round (packages/core/src/bridgesettle.ts, OPTICAL-DESIGN.md G7): the books and the plan file, with
// made-up coins and ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { booksDifference, booksLines, heldOnCardano, lockId, makePlan } from 'cold-crossing/bridgesettle.js';

const ASSET = 'e6'.repeat(28) + '0014df10745553444d';
const coin = (lovelace: string, token?: string, unit = ASSET) => ({ amount: [{ unit: 'lovelace', quantity: lovelace }, ...(token ? [{ unit, quantity: token }] : [])] });
const TX = 'ab'.repeat(32);
const BURN = 'cd'.repeat(32);

test('held on Cardano counts the bridged token only, across coins', () => {
  assert.equal(heldOnCardano([coin('1500000', '10000000'), coin('2000000'), coin('1200000', '1000000'), coin('1100000', '7', 'ff'.repeat(30))], ASSET), 11_000_000n);
  assert.equal(heldOnCardano([], ASSET), 0n);
});

test('the books balance when held = outstanding + pending mints + pending payouts', () => {
  const b = { held: 111_000_000n, outstanding: 100_000_000n, pendingMints: 10_000_000n, pendingPayouts: 1_000_000n };
  assert.equal(booksDifference(b), 0n);
  const lines = booksLines(b);
  assert.match(lines[0]!, /held on Cardano 111 tUSDM = outstanding 100 tUSDM \+ pending mints 10 tUSDM \+ pending payouts 1 tUSDM/);
  assert.match(lines[1]!, /balanced\./);
});

test('more held than accounted for names a young or rejected lock; less held names a missing payout or a double mint', () => {
  const more = booksLines({ held: 12_000_000n, outstanding: 10_000_000n, pendingMints: 0n, pendingPayouts: 0n }).join(' ');
  assert.match(more, /NOT balanced: 2 tUSDM more held/);
  assert.match(more, /younger than the scan's depth/);
  const less = booksLines({ held: 9_500_000n, outstanding: 10_000_000n, pendingMints: 0n, pendingPayouts: 0n }).join(' ');
  assert.match(less, /NOT balanced: 0\.5 tUSDM less held/);
  assert.match(less, /minted twice/);
});

test('the plan carries the lists, the sums and whether the books balance', () => {
  const p = makePlan([{ lock: lockId({ txHash: TX, index: 1 }), amount: 10_000_000n }], [{ burn: BURN, amount: 1_000_000n }],
    [{ burn: 'ef'.repeat(32), paidIn: '12'.repeat(32) }], 111_000_000n, 100_000_000n);
  assert.equal(p.kind, 'bridge-settle-plan');
  assert.deepEqual(p.mints, [{ lock: `${TX}#1`, amount: '10000000' }]);
  assert.deepEqual(p.payouts, [{ burn: BURN, amount: '1000000' }]);
  assert.deepEqual(p.books, { held: '111000000', outstanding: '100000000', pendingMints: '10000000', pendingPayouts: '1000000', balanced: true });
  assert.equal(makePlan([], [], [], 1n, 0n).books.balanced, false);
  assert.equal(JSON.parse(JSON.stringify(p)).books.balanced, true, 'plain JSON: no bigint');
});

test('the plan refuses ids that are not lock or burn ids', () => {
  assert.throws(() => makePlan([{ lock: TX, amount: 1n }], [], [], 0n, 0n), /Not a lock id/);
  assert.throws(() => makePlan([], [{ burn: 'xyz', amount: 1n }], [], 0n, 0n), /Not a burn id/);
  assert.throws(() => makePlan([], [], [{ burn: BURN.toUpperCase(), paidIn: TX }], 0n, 0n), /Not a burn id/);
});
