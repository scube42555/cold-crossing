// G8 tranches (packages/core/src/bridgetranche.ts): the record of payouts held for later, their opening times, and the
// tranche file. Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { addHeld, emptyHeld, mergeHeld, parseHeld, parseTranche, pickWindows, stillHeld, TRANCHE_MAX, type HeldPayout } from 'cold-crossing/bridgetranche.js';
import { makePlan } from 'cold-crossing/bridgesettle.js';

const hex = (n: number) => randomBytes(n).toString('hex');
const heldOne = (fromSlot: number, ttlSlot: number, burn = hex(32)): HeldPayout => ({ burn, txHash: hex(32), amount: '1000000', fromSlot, ttlSlot, spent: [`${hex(32)}#0`, `${hex(32)}#1`] });

test('a held payout stays held until it is on Cardano or both clocks are past its window', () => {
  const h = heldOne(1000, 2000);
  const rec = { ...emptyHeld(), held: [h] };
  assert.equal(stillHeld(rec, 1500, 1500, new Set()).length, 1, 'inside its window');
  assert.equal(stillHeld(rec, 2000, 2000, new Set()).length, 1, 'at its last slot it can still land');
  assert.equal(stillHeld(rec, 2001, 2001, new Set()).length, 0, 'past it on both clocks: closed');
  // Neither side alone can close it early: a hot side that reports a late tip, or a cold clock that runs fast.
  assert.equal(stillHeld(rec, 99_999, 1500, new Set()).length, 1);
  assert.equal(stillHeld(rec, 1500, 99_999, new Set()).length, 1);
  // On Cardano: paid, no longer held (the burn is then marked, not paid).
  assert.equal(stillHeld(rec, 1500, 1500, new Set([h.txHash])).length, 0);
});

test('the record refuses a burn held twice, drops what is closed, and is checked when read', () => {
  const a = heldOne(1000, 2000);
  const closed = heldOne(100, 200);
  let rec = addHeld(emptyHeld(), [a, closed], 0, 0, new Set());
  assert.equal(rec.held.length, 2);
  assert.throws(() => addHeld(rec, [heldOne(3000, 4000, a.burn)], 500, 500, new Set()), /already has a held payout/);
  rec = addHeld(rec, [heldOne(3000, 4000)], 500, 500, new Set());
  assert.deepEqual(rec.held.map((h) => h.burn).includes(closed.burn), false, 'the closed one is dropped');
  assert.equal(rec.held.length, 2);
  // Once closed, the burn may be held again (a new payout for it).
  addHeld(rec, [heldOne(5000, 6000, closed.burn)], 500, 500, new Set());
  assert.deepEqual(parseHeld(JSON.stringify(rec)), rec);
  assert.throws(() => parseHeld(JSON.stringify({ ...rec, held: [{ ...a, fromSlot: 3000 }] })), /damaged/);
  assert.throws(() => parseHeld(JSON.stringify({ ...rec, held: [{ ...a, spent: ['x#0'] }] })), /damaged/);
  assert.throws(() => parseHeld('{"kind":"bridge-pending"}'), /not a bridge-held record/);
});

test('opening times: sorted, inside the range, at least the gap apart, and refused when they do not fit', () => {
  for (let k = 0; k < 200; k++) {
    const n = 1 + randomInt(10);
    const w = pickWindows(n, 30, 2880, 20, 360, (m) => randomInt(m));
    const t = w.map((x) => x.openSec);
    assert.equal(t.length, n);
    assert.ok(t[0]! >= 30 * 60 && t[n - 1]! <= 2880 * 60, `${t}`);
    for (let i = 1; i < n; i++) assert.ok(t[i]! - t[i - 1]! >= 20 * 60, `${t}`);
    for (const x of w) assert.ok(x.lengthSec >= 360 * 60 && x.lengthSec <= 720 * 60, `${x.lengthSec}`);
  }
  // The extremes of the source give the extremes of the range, to the second.
  assert.deepEqual(pickWindows(3, 30, 100, 20, 60, () => 0), [1800, 3000, 4200].map((openSec) => ({ openSec, lengthSec: 3600 })));
  assert.deepEqual(pickWindows(3, 30, 100, 20, 60, (m) => m - 1), [3600, 4800, 6000].map((openSec) => ({ openSec, lengthSec: 7200 })));
  assert.deepEqual(pickWindows(1, 10, 40, 15, 1000, (m) => m - 1), [{ openSec: 2400, lengthSec: 1440 * 60 }], 'at most 24 h');
  assert.throws(() => pickWindows(4, 30, 80, 20, 60, () => 0), /do not fit/);
  assert.throws(() => pickWindows(2, 10, 10, 15, 60, () => 0), /between 10 and 10 min/);
  assert.throws(() => pickWindows(TRANCHE_MAX + 1, 0, 43200, 20, 60, () => 0), /1 to 20/);
});

test('the windows on chain do not group a tranche: no shared length, openings not whole minutes apart', () => {
  let sameLength = 0;
  let wholeMinutes = 0;
  for (let k = 0; k < 200; k++) {
    const [a, b] = pickWindows(2, 10, 40, 15, 60, (m) => randomInt(m));
    if (a!.lengthSec === b!.lengthSec) sameLength++;
    if ((b!.openSec - a!.openSec) % 60 === 0) wholeMinutes++;
  }
  // By chance: about 200/3601 same lengths and 200/60 whole-minute gaps; before the fix both were 200.
  assert.ok(sameLength < 10, `${sameLength} of 200 with one length`);
  assert.ok(wholeMinutes < 20, `${wholeMinutes} of 200 whole minutes apart`);
});

test('the tranche file: bridge-payouts only, each burn once, at most twenty', () => {
  const p = () => ({ kind: 'bridge-payout', version: 1, burnIdHex: hex(32), destination: 'addr_test1…', amount: '1000000', txHex: hex(200), bodyHashHex: hex(32), coldWitnessHex: hex(100) });
  const one = p();
  const t = { kind: 'bridge-tranche', version: 1, payouts: [one, p()] };
  assert.equal(parseTranche(JSON.stringify(t)).payouts.length, 2);
  assert.throws(() => parseTranche(JSON.stringify({ ...t, payouts: [one, one] })), /twice/);
  assert.throws(() => parseTranche(JSON.stringify({ ...t, payouts: [] })), /1 to 20/);
  assert.throws(() => parseTranche(JSON.stringify({ ...t, payouts: [{ ...one, txHex: 'zz' }] })), /not a bridge-payout/);
});

test('the plan counts a held payout in the books and never pays its burn again', () => {
  const burn = hex(32);
  const plan = makePlan([], [], [], 2_000_000n, 1_000_000n, [], [{ burn, amount: 1_000_000n, fromSlot: 10, ttlSlot: 20 }]);
  assert.equal(plan.books.pendingPayouts, '1000000');
  assert.equal(plan.books.balanced, true);
  assert.deepEqual(plan.payouts, []);
  assert.deepEqual(plan.held, [{ burn, amount: '1000000', fromSlot: 10, ttlSlot: 20 }]);
  assert.throws(() => makePlan([], [{ burn, amount: 1_000_000n }], [], 3_000_000n, 1_000_000n, [], [{ burn, amount: 1_000_000n, fromSlot: 10, ttlSlot: 20 }]), /held for later: it is not paid again/);
});

test("the hot side's report fills a lost record, by transaction, and adds nothing twice", () => {
  const a = heldOne(1000, 2000);
  const b = heldOne(3000, 4000, a.burn);  // a second payout for the same burn: both must count
  const lost = mergeHeld(emptyHeld(), [a, b, a]);
  assert.deepEqual(lost.record.held, [a, b]);
  assert.deepEqual(lost.added, [a, b]);
  const again = mergeHeld(lost.record, [a, b]);
  assert.deepEqual(again.added, []);
  assert.equal(again.record.held.length, 2);
  // Paying it is still refused: the burn is held while either can land.
  assert.throws(() => addHeld(again.record, [heldOne(5000, 6000, a.burn)], 2500, 2500, new Set()), /already has a held payout/);
});
