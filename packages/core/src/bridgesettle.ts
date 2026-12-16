// The operator's round (OPTICAL-DESIGN.md G7 `settle`): what is pending, and the books. Pure: no SDK, no keys.
// bridge-plan (cold) works out which locks are not minted, which burns are not paid and which are paid but not marked
// (that takes the operator's keys) and hands the lists here; the cold helper shuffles and runs the acts.
//
// The books, in units of the bridged token: every unit on the lock address is either outstanding on Midnight (minted,
// not burned: the contract's totalMinted), or a lock not minted yet, or a burn not paid out yet. A burn paid on Cardano
// has left the lock address and was taken off totalMinted when it was burned, so it is on neither side.
//   held on Cardano = outstanding + pending mints + pending payouts
// A difference means something the round must not paper over: a lock younger than the scan's depth or one the scan
// rejected (more held), a payout not in the payout list yet or a double mint (less held).

export type CardanoCoin = { amount: { unit: string; quantity: string }[] };

export const LOCK_ID = /^[0-9a-f]{64}#[0-9]{1,4}$/;
export const BURN_ID = /^[0-9a-f]{64}$/;

export const lockId = (l: { txHash: string; index: number }): string => `${l.txHash}#${l.index}`;

/** The bridged token held by these coins (the lock address's), in its smallest unit. */
export const heldOnCardano = (coins: readonly CardanoCoin[], asset: string): bigint => {
  let held = 0n;
  for (const c of coins) for (const a of c.amount) if (a.unit === asset) held += BigInt(a.quantity);
  return held;
};

export type Books = { held: bigint; outstanding: bigint; pendingMints: bigint; pendingPayouts: bigint };

export const booksDifference = (b: Books): bigint => b.held - (b.outstanding + b.pendingMints + b.pendingPayouts);

const units = (q: bigint): string => {
  const neg = q < 0n;
  const v = neg ? -q : q;
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''} tUSDM`;
};

/** The books as lines to show, and what a difference may mean. */
export const booksLines = (b: Books): string[] => {
  const d = booksDifference(b);
  const lines = [
    `Books:     held on Cardano ${units(b.held)} = outstanding ${units(b.outstanding)} + pending mints ${units(b.pendingMints)} + pending payouts ${units(b.pendingPayouts)}`,
  ];
  if (d === 0n) {
    lines.push('           balanced.');
  } else if (d > 0n) {
    lines.push(`           NOT balanced: ${units(d)} more held than accounted for. A lock younger than the scan's depth (wait for its`);
    lines.push("           confirmations and start again), or a lock the scan rejected (it needs a decision by hand).");
  } else {
    lines.push(`           NOT balanced: ${units(-d)} less held than accounted for. A payout on Cardano missing from the payout list`);
    lines.push('           (make a fresh one), or a unit minted twice: stop and look before anything else is minted or paid.');
  }
  return lines;
};

/** bridge-settle-plan.json: what bridge-plan found, for the cold helper on the same machine (never sent as it is). */
export type SettlePlan = {
  kind: 'bridge-settle-plan';
  version: 1;
  mints: { lock: string; amount: string }[];
  payouts: { burn: string; amount: string }[];
  marks: { burn: string; paidIn: string }[];
  books: { held: string; outstanding: string; pendingMints: string; pendingPayouts: string; balanced: boolean };
};

export const makePlan = (
  mints: { lock: string; amount: bigint }[],
  payouts: { burn: string; amount: bigint }[],
  marks: { burn: string; paidIn: string }[],
  held: bigint,
  outstanding: bigint,
): SettlePlan => {
  for (const m of mints) if (!LOCK_ID.test(m.lock)) throw new Error(`Not a lock id: ${m.lock}`);
  for (const p of [...payouts, ...marks]) if (!BURN_ID.test(p.burn)) throw new Error(`Not a burn id: ${p.burn}`);
  const b: Books = {
    held,
    outstanding,
    pendingMints: mints.reduce((s, m) => s + m.amount, 0n),
    pendingPayouts: payouts.reduce((s, p) => s + p.amount, 0n),
  };
  return {
    kind: 'bridge-settle-plan',
    version: 1,
    mints: mints.map((m) => ({ lock: m.lock, amount: m.amount.toString() })),
    payouts: payouts.map((p) => ({ burn: p.burn, amount: p.amount.toString() })),
    marks,
    books: {
      held: b.held.toString(),
      outstanding: b.outstanding.toString(),
      pendingMints: b.pendingMints.toString(),
      pendingPayouts: b.pendingPayouts.toString(),
      balanced: booksDifference(b) === 0n,
    },
  };
};
