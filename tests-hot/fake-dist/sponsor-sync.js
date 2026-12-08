// Stand-in for dist/sponsor-sync.js in the hot page tests: no wallet, no network. Prints its arguments and "saves" a state.
import { writeFileSync } from 'node:fs';

const name = 'wallet-state-mn_addr_preprod1rwkswmczy5przerxkwn5anxtgjge40a5m6cputamv9styeplzx3q222lwj.json';
if (process.argv.includes('--address')) {
  // The real one derives it from SPONSOR_MNEMONIC; the stand-in knows only this one, and only if the variable is set.
  if (!process.env.SPONSOR_MNEMONIC) {
    console.error('Set SPONSOR_MNEMONIC.');
    process.exit(1);
  }
  console.log(name.slice('wallet-state-'.length, -'.json'.length));
  process.exit(0);
}
console.log(`Network:  ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
// As the real one: where it resumes from first, then the sync. FAKE_SYNC_FIRST: no saved state; FAKE_SYNC_MS: how long.
console.log(process.env.FAKE_SYNC_FIRST ? 'No saved state (stand-in): first sync. It can take hours.' : 'Resuming from stand-in (last saved now).');
const syncMs = Number(process.env.FAKE_SYNC_MS ?? '0');
if (syncMs > 0) await new Promise((r) => setTimeout(r, syncMs));
writeFileSync(name, '{}', { mode: 0o600 });
console.log(`Synced in 1 s (1 updates); saved the synced wallet state to ${name}.`);
process.exit(0);
