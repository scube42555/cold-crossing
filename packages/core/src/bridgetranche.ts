// G8 tranches (OPTICAL-DESIGN.md): payouts signed ahead and held for later. Pure: no SDK, no Cardano library.
//
// A held payout stays valid until its window closes, so the cold side keeps a record of it (bridge-held.json, in the
// cold bridge folder) and never signs a second payout for that burn while the first could still land: that would pay
// the burn twice. The record also keeps the coins each one spends, so a payout signed later leaves them alone.
// An entry is dropped once its payout is on Cardano (listed in the payout input), or once its window is certainly
// closed: both the hot side's tip and this machine's own clock past it, so neither side alone can end it early.
import { BURN_ID } from './bridgesettle.js';

export const HELD_FILE = 'bridge-held.json';
/** Payouts in one tranche: enough for a long exit, few enough to bound a file over light and the fee coins needed. */
export const TRANCHE_MAX = 20;

export type HeldPayout = {
  burn: string;
  /** The payout's transaction id (its body hash): how it is recognised once on Cardano. */
  txHash: string;
  amount: string;
  fromSlot: number;
  ttlSlot: number;
  /** The coins it spends, "txHash#index". */
  spent: string[];
};
export type HeldRecord = { kind: 'bridge-held'; version: 1; held: HeldPayout[] };

/** bridge-tranche.json: cold → hot. The held payouts, each as bridge-payout.json is (the transaction, the cold signature). */
export type TrancheFile = {
  kind: 'bridge-tranche';
  version: 1;
  payouts: { kind: 'bridge-payout'; version: 1; burnIdHex: string; destination: string; amount: string; txHex: string; bodyHashHex: string; coldWitnessHex: string }[];
};

const HASH = /^[0-9a-f]{64}$/;
const COIN = /^[0-9a-f]{64}#\d{1,5}$/;
const slot = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

export const emptyHeld = (): HeldRecord => ({ kind: 'bridge-held', version: 1, held: [] });

/** The record as read from disk, checked; anything else is an error (the file is the cold side's own, so a bad one means damage). */
export const parseHeld = (text: string): HeldRecord => {
  const v = JSON.parse(text) as HeldRecord;
  if (v?.kind !== 'bridge-held' || v.version !== 1 || !Array.isArray(v.held)) throw new Error('not a bridge-held record');
  for (const h of v.held) {
    if (!BURN_ID.test(h?.burn) || !HASH.test(h.txHash) || !/^\d{1,30}$/.test(h.amount) || !slot(h.fromSlot) || !slot(h.ttlSlot)
      || !(h.fromSlot < h.ttlSlot) || !Array.isArray(h.spent) || !h.spent.every((c) => COIN.test(c))) {
      throw new Error(`a held payout in the record is damaged (burn ${String(h?.burn).slice(0, 16)}…)`);
    }
  }
  return v;
};

/**
 * The held payouts that can still land: not on Cardano yet (`paidTxs`, the payout input's payouts), and a window that
 * is not certainly closed. Closed means the hot side's tip and this machine's clock are both past its last slot.
 */
export const stillHeld = (rec: HeldRecord, tipSlot: number, nowSlot: number, paidTxs: Set<string>): HeldPayout[] =>
  rec.held.filter((h) => !paidTxs.has(h.txHash) && !(Math.min(tipSlot, nowSlot) > h.ttlSlot));

/** The record after a tranche is signed: what can still land, plus the new ones. A burn held twice is refused. */
export const addHeld = (rec: HeldRecord, added: HeldPayout[], tipSlot: number, nowSlot: number, paidTxs: Set<string>): HeldRecord => {
  const keep = stillHeld(rec, tipSlot, nowSlot, paidTxs);
  const burns = new Set(keep.map((h) => h.burn));
  for (const h of added) {
    if (burns.has(h.burn)) throw new Error(`burn ${h.burn.slice(0, 16)}… already has a held payout`);
    burns.add(h.burn);
  }
  return { kind: 'bridge-held', version: 1, held: [...keep, ...added] };
};

/**
 * The record with held payouts from the hot side's report added (already checked: core/bridgepayout.ts heldFromReport).
 * By transaction, not by burn: if two payouts for one burn are both held, both count, and the burn is not paid a third
 * time. Returns the new record and how many entries were not in it.
 */
export const mergeHeld = (rec: HeldRecord, reported: HeldPayout[]): { record: HeldRecord; added: HeldPayout[] } => {
  const known = new Set(rec.held.map((h) => h.txHash));
  const added = reported.filter((h) => !known.has(h.txHash) && (known.add(h.txHash), true));
  return { record: { kind: 'bridge-held', version: 1, held: [...rec.held, ...added] }, added };
};

/** The longest window a held payout gets (minutes): a missed one holds its burn no longer than this past its opening. */
export const WINDOW_MAX_MIN = 1440;

/**
 * `count` windows, in seconds from now (one Cardano preprod slot is one second): openings spread at random between
 * `firstMin` and `lastMin` minutes, sorted, at least `gapMin` apart (so two payouts never land in one block, which would
 * link them), and each its own length between `validMin` and twice that (at most WINDOW_MAX_MIN).
 * Every window is public on Cardano (invalid_before, invalid_hereafter). To the second, and each of its own length, so
 * a tranche's payouts cannot be grouped by windows of one length, or by openings a whole number of minutes apart from
 * the tip they were signed at. `randInt(n)` gives 0 to n-1 and must be a cryptographic source (node:crypto randomInt):
 * the times must not be guessable from the burns.
 */
export const pickWindows = (
  count: number,
  firstMin: number,
  lastMin: number,
  gapMin: number,
  validMin: number,
  randInt: (n: number) => number,
): { openSec: number; lengthSec: number }[] => {
  if (!(Number.isInteger(count) && count >= 1 && count <= TRANCHE_MAX)) throw new Error(`a tranche is 1 to ${TRANCHE_MAX} payouts`);
  const room = (lastMin - firstMin - (count - 1) * gapMin) * 60;
  if (!(Number.isInteger(firstMin) && Number.isInteger(lastMin) && Number.isInteger(gapMin) && firstMin >= 0 && gapMin >= 1 && room >= 0)) {
    throw new Error(`${count} payouts at least ${gapMin} min apart do not fit between ${firstMin} and ${lastMin} min: give them more time`);
  }
  if (!(Number.isInteger(validMin) && validMin >= 1 && validMin <= WINDOW_MAX_MIN)) throw new Error(`a window is 1 to ${WINDOW_MAX_MIN} min`);
  const shortest = validMin * 60;
  const longest = Math.min(2 * validMin, WINDOW_MAX_MIN) * 60;
  // Points in the room left once the gaps are taken out, sorted; adding the gaps back keeps them apart and uniform.
  const points = Array.from({ length: count }, () => randInt(room + 1)).sort((a, b) => a - b);
  return points.map((p, i) => ({ openSec: firstMin * 60 + p + i * gapMin * 60, lengthSec: shortest + randInt(longest - shortest + 1) }));
};

/** The tranche file, checked on arrival (hot) before anything in it is used. */
export const parseTranche = (text: string): TrancheFile => {
  const v = JSON.parse(text) as TrancheFile;
  if (v?.kind !== 'bridge-tranche' || v.version !== 1 || !Array.isArray(v.payouts) || v.payouts.length < 1 || v.payouts.length > TRANCHE_MAX) {
    throw new Error(`not a bridge-tranche file of 1 to ${TRANCHE_MAX} payouts`);
  }
  const burns = new Set<string>();
  for (const p of v.payouts) {
    if (p?.kind !== 'bridge-payout' || p.version !== 1 || !BURN_ID.test(p.burnIdHex) || !HASH.test(p.bodyHashHex) || typeof p.txHex !== 'string'
      || !/^([0-9a-f]{2})+$/.test(p.txHex) || typeof p.coldWitnessHex !== 'string' || !/^([0-9a-f]{2})+$/.test(p.coldWitnessHex)) {
      throw new Error('a payout in the tranche is not a bridge-payout');
    }
    if (burns.has(p.burnIdHex)) throw new Error(`burn ${p.burnIdHex.slice(0, 16)}… is in the tranche twice`);
    burns.add(p.burnIdHex);
  }
  return v;
};
