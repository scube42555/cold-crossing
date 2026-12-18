// The cold side's record of payouts held for later (core/bridgetranche.ts), read and written in the cold bridge folder.
// bridge-plan, bridge-payout and bridge-tranche-pay all read it: a burn with a held payout is never paid a second time
// while that payout could still land, and the coins it spends are left alone.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { type PayoutInput, heldFromReport, networkOfAddress } from './bridgepayout.js';
import { type HeldPayout, type HeldRecord, HELD_FILE, emptyHeld, mergeHeld, parseHeld, stillHeld } from './bridgetranche.js';
import { slotOf } from './cardano.js';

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

/**
 * What can still land: this machine's record, plus the hot side's report of the held payouts it keeps (each checked
 * here: this cold share's own signature; everything read from the transaction). A report entry the record lacks (the
 * record lost, as on Tails after a power cut) is written back into it and said; a refused one is said and ignored.
 */
export const heldNow = (
  csl: typeof CSL,
  path: string,
  input: PayoutInput,
  op: { coldKeyHashHex: string; openBurnId: (sealed: Uint8Array) => Uint8Array },
  say: (line: string) => void = console.log,
): HeldPayout[] => {
  const rec = readHeld(path);
  const report = heldFromReport(csl, input.held ?? [], { ...op, lockAddress: input.lockAddress, asset: input.asset, feeAddress: input.feeAddress });
  for (const r of report.refused) say(`  ${r}; ignored`);
  const { record, added } = mergeHeld(rec, report.held);
  const paid = new Set(input.payouts.map((p) => p.txHash));
  const now = stillHeld(record, input.tipSlot, slotOf(networkOfAddress(csl, input.lockAddress), new Date()), paid);
  const live = added.filter((a) => now.some((h) => h.txHash === a.txHash));
  if (live.length) {
    writeHeld(record, path);
    say(`Held:      ${live.length} payout(s) held for later that ${path} did not list, from the hot side's report (signed by this cold share): added to it.`);
  }
  return now;
};
