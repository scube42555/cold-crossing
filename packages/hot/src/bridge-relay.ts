// Hot: the bridge's relay, run when wanted (BRIDGE-DESIGN.md section 6, phase B5). One command for everything the hot
// side gathers for the cold machine, in the current folder (a folder of its own for the bridge is best, apart from the
// Preprod wallet's files):
//   1. bridge-scan          locks on Cardano preprod not yet minted          -> bridge-pending.json
//   2. bridge-payout-prep   lock and fee coins, parameters, earlier payouts  -> bridge-payout-input.json   (needs BRIDGE_HOT_MNEMONIC)
//   3. hot-contract-feed    the bridge contract's state on Midnight Preview  -> cold-contract.feed.json
//   4. hot-zswap-feed       the cold wallet's shielded coins on Preview      -> cold-zswap.feed.json       (if cold-shielded-txs.txt exists)
// The names are the hot scripts' defaults: in the bridge's own folder they are the Preview files (sponsor-submit appends
// the cold wallet's Preview transactions to cold-shielded-txs.txt there).
// Each is the script of the same name, run with this Node; a step that fails stops the rest. Nothing here holds a cold
// secret. Afterwards it lists the files to take across, with the QR kind for each (qr-send <kind> <file>).
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC      (only for step 2; without it step 2 is skipped)
//   node <project>/dist/bridge-relay.js [--config bridge-config.json]
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pinnedBridgeIndex } from './bridgecontracts.js';
import { bridgeIndexOf } from './bridgeops.js';
import { netsOfConfig } from './bridgenetcli.js';

const dist = import.meta.dirname;
const ci = process.argv.indexOf('--config');
const config = ci > 0 ? process.argv[ci + 1]! : 'bridge-config.json';
if (!existsSync(config)) {
  console.error(`${config} is not in this folder: run the relay in the bridge's working folder.`);
  process.exit(2);
}
const parsed = JSON.parse(readFileSync(config, 'utf8'));
const nets = netsOfConfig(parsed, config);
const address = parsed?.midnight?.contractAddress;
const index = bridgeIndexOf(parsed);
if (pinnedBridgeIndex(nets.midnight, address) !== index) {
  console.error(`${config} does not name bridge ${index}'s pinned contract (npm run pin:bridge with this config, then rebuild).`);
  process.exit(2);
}
console.log(`Bridge ${index} (${nets.label}): contract ${address}`);
const hotPhrase = process.env.BRIDGE_HOT_MNEMONIC;
delete process.env.BRIDGE_HOT_MNEMONIC;

const run = (title: string, script: string, args: string[], extraEnv: Record<string, string> = {}): void => {
  console.log(`\n== ${title}`);
  const r = spawnSync(process.execPath, [join(dist, script), ...args], { stdio: 'inherit', env: { ...process.env, ...extraEnv } });
  if (r.status !== 0) {
    console.error(`\n${script} stopped (exit ${r.status ?? r.signal}). The steps after it were not run.`);
    process.exit(1);
  }
};

run(`1. Locks on Cardano ${nets.cardano}`, 'bridge-scan.js', ['--config', config]);
if (hotPhrase) run('2. What a payout needs', 'bridge-payout-prep.js', ['--config', config], { BRIDGE_HOT_MNEMONIC: hotPhrase });
else console.log('\n== 2. What a payout needs: skipped (BRIDGE_HOT_MNEMONIC is not set; only needed when a burn is waiting)');
run(`3. The bridge contract on Midnight ${nets.midnight}`, 'hot-contract-feed.js', [address], { MIDNIGHT_NETWORK: nets.midnight });
if (existsSync('cold-shielded-txs.txt')) {
  run(`4. The cold wallet's shielded coins on Midnight ${nets.midnight}`, 'hot-zswap-feed.js', ['--list', 'cold-shielded-txs.txt', '--out', 'cold-zswap.feed.json'], { MIDNIGHT_NETWORK: nets.midnight });
} else console.log("\n== 4. The cold wallet's coins: skipped (no cold-shielded-txs.txt here)");

const files: [string, string, string][] = [
  ['bridge-pending.json', 'bpending', 'the locks, for cold:bridge-mint'],
  ['bridge-payout-input.json', 'bpayin', 'for cold:bridge-payout and cold:bridge-mark-paid'],
  ['cold-contract.feed.json', 'contractfeed', 'the contract state, for every cold bridge step'],
  ['cold-zswap.feed.json', 'zswapfeed', "the cold wallet's coins, for cold:bridge-burn"],
];
console.log('\nTake to the cold machine (a file, or QR: node <project>/dist/qr-send.js <kind> <file>):');
for (const [f, kind, what] of files) {
  if (existsSync(f)) console.log(`  ${f.padEnd(26)} kind ${kind.padEnd(13)} ${String(statSync(f).size).padStart(7)} bytes  ${what}`);
}
console.log('Build the cold step soon: the contract feed goes stale with any mint or burn, the zswap feed after an hour.');
