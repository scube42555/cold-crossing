// The "sync the sponsor early" notice, printed by the first step of each flow (src/syncprogress.ts decides what it says).
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_FILE_RE, sponsorNotice } from './syncprogress.js';

/** The saved states in `dir` (names and ages only). */
const statesIn = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => STATE_FILE_RE.test(n))
        .map((name) => ({ name, mtimeMs: statSync(resolve(dir, name)).mtimeMs }))
    : [];

/**
 * Hot machine: look at the saved sponsor states (file names and ages only; nothing is read or decrypted): in the state
 * folder (MIDNIGHT_WALLET_STATE_DIR, default `.wallet-state/` here) and, under their older names, in this folder.
 */
export const printSponsorNotice = (dir = '.'): void => {
  const stateDir = process.env.MIDNIGHT_WALLET_STATE_DIR?.trim() || resolve(dir, '.wallet-state');
  const files = [...statesIn(stateDir), ...statesIn(dir)];
  const { level, lines } = sponsorNotice(files, Date.now(), resolve(dir));
  const out = level === 'warn' ? console.warn : console.log;
  out('');
  for (const l of lines) out(l);
  out('');
};

/** Cold machine: it cannot see the hot machine, so a reminder only. */
export const COLD_SYNC_REMINDER =
  'Reminder: the last step, sponsor-submit on the hot machine, needs the sponsor wallet synced. If it has not been synced ' +
  'recently, start `npm run hot:sponsor-sync` on the hot machine now; a first sync takes hours.';
