// The cold side's record of payouts held for later (core/bridgetranche.ts), read and written in the cold bridge folder.
// bridge-plan, bridge-payout and bridge-tranche-pay all read it: a burn with a held payout is never paid a second time
// while that payout could still land, and the coins it spends are left alone.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { type HeldPayout, type HeldRecord, HELD_FILE, emptyHeld, parseHeld, stillHeld } from './bridgetranche.js';
import { preprodSlotOf } from './cardano.js';

/** The record, or an empty one if there is none yet. A damaged one throws: paying without it could pay a burn twice. */
export const readHeld = (path = HELD_FILE): HeldRecord => {
  if (!existsSync(path)) return emptyHeld();
  try {
    return parseHeld(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}. It lists the payouts held for later; without it a burn could be paid twice. Restore it from a backup before paying anything.`);
  }
};

/** Written whole, then renamed over the old one, so a crash leaves the old record or the new, never half of one. */
export const writeHeld = (rec: HeldRecord, path = HELD_FILE): void => {
  writeFileSync(`${path}.new`, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${path}.new`, path);
};

/** What can still land, by the payout input's tip and payouts and this machine's clock. */
export const heldNow = (path: string, tipSlot: number, payouts: { txHash: string }[]): HeldPayout[] =>
  stillHeld(readHeld(path), tipSlot, preprodSlotOf(new Date()), new Set(payouts.map((p) => p.txHash)));
