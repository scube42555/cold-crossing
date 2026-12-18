// The operator's round (OPTICAL-DESIGN.md G7 `settle`): what is pending, and the books. Pure: no SDK, no keys.
// bridge-plan (cold) works out which locks are not minted, which burns are not paid and which are paid but not marked
// (that takes the operator's keys) and hands the lists here; the cold helper shuffles and runs the acts.
//
// The books, in units of the bridged token: every unit on the lock address is either outstanding on Midnight (minted,
// not burned: the contract's totalMinted), or a lock not minted yet, or a burn not paid out yet. A burn paid on Cardano
// has left the lock address and was taken off totalMinted when it was burned, so it is on neither side.
//   held on Cardano = outstanding + pending mints + young locks + pending payouts
// Young locks are valid locks fewer than the scan's depth blocks deep: on the lock address already, minted by a later
// round. The scan lists them; the cold side counts one only if the payout input's lock coins hold it (checkYoung).
// A difference means something the round must not paper over: a lock the scan rejected or did not list (more held), a
// payout not in the payout list yet or a double mint (less held).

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

export type Books = { held: bigint; outstanding: bigint; pendingMints: bigint; pendingPayouts: bigint; young?: bigint };

export const booksDifference = (b: Books): bigint => b.held - (b.outstanding + b.pendingMints + (b.young ?? 0n) + b.pendingPayouts);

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
    `Books:     held on Cardano ${units(b.held)} = outstanding ${units(b.outstanding)} + pending mints ${units(b.pendingMints)} + pending payouts ${units(b.pendingPayouts)}` +
      (b.young ? ` + young locks ${units(b.young)}` : ''),
  ];
  if (d === 0n) {
    lines.push('           balanced.');
  } else if (d > 0n) {
    lines.push(`           NOT balanced: ${units(d)} more held than accounted for. A lock the scan rejected (it needs a decision by`);
    lines.push('           hand), or one it did not list: one that came after the scan, or a young one from an older bridge-scan');
    lines.push('           (wait for its confirmations and start again).');
  } else {
    lines.push(`           NOT balanced: ${units(-d)} less held than accounted for. A payout on Cardano missing from the payout list`);
    lines.push('           (make a fresh one), or a unit minted twice: stop and look before anything else is minted or paid.');
  }
  return lines;
};

/**
 * The scan's young locks, each counted only if the payout input's lock coins hold it: the coin `txHash#index` with
 * exactly that quantity of `asset`, one of the bridge's sizes, not also listed as a lock deep enough, younger than the
 * scan's depth. Anything else throws: a wrong young lock could otherwise hide a real difference in the books.
 */
export const checkYoung = (
  young: readonly { txHash: string; index: number; quantity: string; depth: number }[],
  lockCoins: readonly (CardanoCoin & { txHash: string; index: number })[],
  asset: string,
  sizes: readonly string[],
  deep: readonly { txHash: string; index: number }[],
  depthAsked: number | undefined,
): { lock: string; amount: bigint; depth: number }[] => {
  const seen = new Set<string>();
  const deepIds = new Set(deep.map(lockId));
  return young.map((y) => {
    const id = lockId(y);
    const what = `The scan's young lock ${id.slice(0, 16)}…#${y.index}`;
    if (!LOCK_ID.test(id)) throw new Error(`${what} is not a lock id.`);
    if (seen.has(id)) throw new Error(`${what} is listed twice.`);
    seen.add(id);
    if (deepIds.has(id)) throw new Error(`${what} is also listed as deep enough.`);
    if (!sizes.includes(y.quantity)) throw new Error(`${what}: ${y.quantity} units is not one of the sizes.`);
    if (!Number.isInteger(y.depth) || y.depth < 1 || (depthAsked !== undefined && y.depth >= depthAsked)) {
      throw new Error(`${what}: ${y.depth} blocks deep is not younger than the scan's depth (${depthAsked ?? 'not given'}).`);
    }
    const coin = lockCoins.find((c) => c.txHash === y.txHash && c.index === y.index);
    if (!coin) throw new Error(`${what} is not among the lock address's coins in the payout input.`);
    if (heldOnCardano([coin], asset) !== BigInt(y.quantity)) throw new Error(`${what}: the coin holds another amount than the scan says.`);
    return { lock: id, amount: BigInt(y.quantity), depth: y.depth };
  });
};

/** bridge-settle-plan.json: what bridge-plan found, for the cold helper on the same machine (never sent as it is). */
export type SettlePlan = {
  kind: 'bridge-settle-plan';
  version: 1;
  mints: { lock: string; amount: string }[];
  payouts: { burn: string; amount: string }[];
  marks: { burn: string; paidIn: string }[];
  /** Locks below the scan's depth: in the books, minted by a later round. */
  young: { lock: string; amount: string; depth: number }[];
  /** Burns with a payout held for later (G8): pending payouts in the books, not paid again this round. */
  held: { burn: string; amount: string; fromSlot: number; ttlSlot: number }[];
  books: { held: string; outstanding: string; pendingMints: string; pendingPayouts: string; young: string; balanced: boolean };
};

export const makePlan = (
  mints: { lock: string; amount: bigint }[],
  payouts: { burn: string; amount: bigint }[],
  marks: { burn: string; paidIn: string }[],
  held: bigint,
  outstanding: bigint,
  young: { lock: string; amount: bigint; depth: number }[] = [],
  heldPayouts: { burn: string; amount: bigint; fromSlot: number; ttlSlot: number }[] = [],
): SettlePlan => {
  for (const m of [...mints, ...young]) if (!LOCK_ID.test(m.lock)) throw new Error(`Not a lock id: ${m.lock}`);
  for (const p of [...payouts, ...marks, ...heldPayouts]) if (!BURN_ID.test(p.burn)) throw new Error(`Not a burn id: ${p.burn}`);
  const heldIds = new Set(heldPayouts.map((h) => h.burn));
  // A burn is paid by its held payout or by this round, never both: that would pay it twice.
  for (const p of payouts) if (heldIds.has(p.burn)) throw new Error(`Burn ${p.burn.slice(0, 16)}… has a payout held for later: it is not paid again.`);
  const b: Books = {
    held,
    outstanding,
    pendingMints: mints.reduce((s, m) => s + m.amount, 0n),
    pendingPayouts: [...payouts, ...heldPayouts].reduce((s, p) => s + p.amount, 0n),
    young: young.reduce((s, y) => s + y.amount, 0n),
  };
  return {
    kind: 'bridge-settle-plan',
    version: 1,
    mints: mints.map((m) => ({ lock: m.lock, amount: m.amount.toString() })),
    payouts: payouts.map((p) => ({ burn: p.burn, amount: p.amount.toString() })),
    marks,
    young: young.map((y) => ({ lock: y.lock, amount: y.amount.toString(), depth: y.depth })),
    held: heldPayouts.map((h) => ({ burn: h.burn, amount: h.amount.toString(), fromSlot: h.fromSlot, ttlSlot: h.ttlSlot })),
    books: {
      held: b.held.toString(),
      outstanding: b.outstanding.toString(),
      pendingMints: b.pendingMints.toString(),
      pendingPayouts: b.pendingPayouts.toString(),
      young: b.young!.toString(),
      balanced: booksDifference(b) === 0n,
    },
  };
};
