// The operator's round (packages/core/src/bridgesettle.ts, OPTICAL-DESIGN.md G7): the books and the plan file, with
// made-up coins and ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { booksDifference, booksLines, checkYoung, heldOnCardano, lockId, makePlan } from 'cold-crossing/bridgesettle.js';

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
  assert.match(more, /rejected/);
  assert.match(more, /did not list/);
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
  assert.deepEqual(p.books, { held: '111000000', outstanding: '100000000', pendingMints: '10000000', pendingPayouts: '1000000', young: '0', balanced: true });
  assert.deepEqual(p.young, []);
  assert.equal(makePlan([], [], [], 1n, 0n).books.balanced, false);
  assert.equal(JSON.parse(JSON.stringify(p)).books.balanced, true, 'plain JSON: no bigint');
});

test('the plan refuses ids that are not lock or burn ids', () => {
  assert.throws(() => makePlan([{ lock: TX, amount: 1n }], [], [], 0n, 0n), /Not a lock id/);
  assert.throws(() => makePlan([], [{ burn: 'xyz', amount: 1n }], [], 0n, 0n), /Not a burn id/);
  assert.throws(() => makePlan([], [], [{ burn: BURN.toUpperCase(), paidIn: TX }], 0n, 0n), /Not a burn id/);
});

const SIZES = ['1000000', '10000000', '100000000'];
const YTX = 'ef'.repeat(32);
const lockCoin = (txHash: string, index: number, token: string) => ({ txHash, index, ...coin('1055950', token) });

test('young locks are in the books and in the plan, not among the mints', () => {
  const young = checkYoung([{ txHash: YTX, index: 0, quantity: '1000000', depth: 6 }], [lockCoin(TX, 0, '1000000'), lockCoin(YTX, 0, '1000000')], ASSET, SIZES, [{ txHash: TX, index: 0 }], 10);
  assert.deepEqual(young, [{ lock: `${YTX}#0`, amount: 1_000_000n, depth: 6 }]);
  // held 2 = outstanding 0 + pending mints 1 + young 1: a round started minutes after a lock balances
  const p = makePlan([{ lock: lockId({ txHash: TX, index: 0 }), amount: 1_000_000n }], [], [], 2_000_000n, 0n, young);
  assert.equal(p.books.balanced, true);
  assert.equal(p.books.young, '1000000');
  assert.deepEqual(p.young, [{ lock: `${YTX}#0`, amount: '1000000', depth: 6 }]);
  assert.equal(p.mints.length, 1);
  assert.match(booksLines({ held: 2_000_000n, outstanding: 0n, pendingMints: 1_000_000n, pendingPayouts: 0n, young: 1_000_000n })[0]!, /\+ young locks 1 tUSDM$/);
  assert.equal(makePlan([{ lock: lockId({ txHash: TX, index: 0 }), amount: 1_000_000n }], [], [], 2_000_000n, 0n).books.balanced, false, 'without them it does not');
  assert.equal(booksLines({ held: 1n, outstanding: 1n, pendingMints: 0n, pendingPayouts: 0n })[0]!.includes('young'), false, 'none: not shown');
});

test('a young lock counts only if the lock coins hold it, as the scan says', () => {
  const coins = [lockCoin(YTX, 0, '1000000'), lockCoin(TX, 1, '1000000')];
  const y = { txHash: YTX, index: 0, quantity: '1000000', depth: 3 };
  const refused = (young: typeof y[], why: RegExp, deep: { txHash: string; index: number }[] = [], depth: number | undefined = 10) =>
    assert.throws(() => checkYoung(young, coins, ASSET, SIZES, deep, depth), why);
  refused([{ ...y, index: 5 }], /not among the lock address's coins/);
  refused([{ ...y, quantity: '10000000' }], /another amount/);
  refused([{ ...y, quantity: '5' }], /not one of the sizes/);
  refused([y, y], /listed twice/);
  refused([y], /also listed as deep enough/, [{ txHash: YTX, index: 0 }]);
  refused([{ ...y, depth: 10 }], /not younger than the scan's depth/);
  refused([{ ...y, depth: 0 }], /not younger/);
  refused([{ ...y, txHash: 'xyz' }], /not a lock id/);
  assert.equal(checkYoung([y], coins, ASSET, SIZES, [], undefined).length, 1, 'a scan without its depth: any depth from 1');
  assert.deepEqual(checkYoung([], coins, ASSET, SIZES, [], undefined), [], 'an older scan has none');
});
