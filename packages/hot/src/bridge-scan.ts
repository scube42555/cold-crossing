// Hot: the relay's scan (BRIDGE-DESIGN.md phase B3, step e). Reads the lock address's transaction history on Cardano
// preprod through Demeter and lists every lock: one fixed size of the bridged token with a sealed destination, at least
// --confirmations blocks deep (default 10), and as `young` the valid locks not that deep yet: they are not minted, only
// counted in the operator's books, so a settle round soon after a lock still balances (OPTICAL-DESIGN.md G7). Writes
// bridge-pending.json for the cold machine (public). It cannot tell which locks are already minted (the contract records
// keyed hashes only the operator can compute): the cold side does.
//   node dist/bridge-scan.js [--config bridge-config.json] [--confirmations 10] [--out bridge-pending.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { type BridgePending, locksInTransaction } from './bridgeops.js';
import { demeter, tip } from './demeter.js';
import { sha256hex } from './mqr.js';
import { localStamp } from './timefmt.js';
import { unitsText } from './bridgeunit.js';
import { netsOfConfig } from './bridgenetcli.js';

const flag = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const configFile = flag('config') ?? 'bridge-config.json';
const depth = Number(flag('confirmations') ?? '10');
const out = flag('out') ?? 'bridge-pending.json';
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config.kind !== 'bridge-config' || config.version !== 1 || !config.midnight?.contractAddress) {
  console.error(`${configFile} is not a bridge-config file with a deployed contract.`);
  process.exit(2);
}
if (!(Number.isInteger(depth) && depth >= 1 && depth <= 2160)) {
  console.error('--confirmations is a whole number of blocks from 1 to 2160.');
  process.exit(2);
}
const lockAddress: string = config.cardano.lockAddress;
const d = demeter(nets.cardano);
const t = await tip(d);
type AddrTx = { tx_hash: string; block_height: number; block_time: number };
const history: AddrTx[] = [];
for (let page = 1; page <= 100; page++) {
  const batch = await d.get<AddrTx[]>(`/addresses/${lockAddress}/transactions?order=asc&page=${page}`, { notFound: [] });
  history.push(...batch);
  if (batch.length < 100) break;
}
const pending: BridgePending = {
  kind: 'bridge-pending',
  version: 1,
  contractAddress: config.midnight.contractAddress,
  lockAddress,
  asset: config.cardano.asset,
  scannedAt: new Date().toISOString(),
  tip: { height: t.height, slot: t.slot },
  locks: [],
  rejected: [],
  depth,
  young: [],
};
let shallow = 0;
for (const h of history) {
  const deep = t.height - h.block_height + 1;
  const utxos = await d.get<{ inputs: { address: string }[]; outputs: { address: string; output_index: number; amount: { unit: string; quantity: string }[] }[] }>(`/txs/${h.tx_hash}/utxos`);
  // A transaction that spends from the lock address needs both shares: it is one of the operator's payouts, and an output
  // of it back to the lock is a payout's leftover, never a lock (it would otherwise be listed as a rejected one).
  if (utxos.inputs.some((i) => i.address === lockAddress)) continue;
  const metadata = await d.get<{ label: string; json_metadata: unknown }[]>(`/txs/${h.tx_hash}/metadata`, { notFound: [] });
  const found = locksInTransaction({ txHash: h.tx_hash, blockHeight: h.block_height, blockTime: h.block_time }, utxos.outputs, metadata, { lockAddress, asset: config.cardano.asset, sizes: config.sizes });
  if (deep < depth) {
    // Not minted before it is deep enough; a young output that is no valid lock waits too, to be judged once deep.
    shallow++;
    pending.young!.push(...found.locks.map((l) => ({ txHash: l.txHash, index: l.index, quantity: l.quantity, depth: deep })));
    continue;
  }
  pending.locks.push(...found.locks);
  pending.rejected.push(...found.rejected);
}
const text = JSON.stringify(pending, null, 2) + '\n';
writeFileSync(out, text);
const tusdm = (q: string) => unitsText(BigInt(q), config.cardano.asset);
console.log(`Lock address ${lockAddress}: ${history.length} transaction(s); tip block ${t.height}.`);
for (const l of pending.locks) console.log(`  lock    ${l.txHash.slice(0, 16)}…#${l.index}  ${tusdm(l.quantity)}  block ${l.blockHeight}, ${localStamp(new Date(l.blockTime * 1000))}  (destination sealed)`);
for (const r of pending.rejected) console.log(`  REJECTED ${r.txHash.slice(0, 16)}…#${r.index}: ${r.reason}`);
for (const y of pending.young!) console.log(`  young   ${y.txHash.slice(0, 16)}…#${y.index}  ${tusdm(y.quantity)}  ${y.depth} of ${depth} blocks: counted in the books, minted by a later round`);
if (shallow > 0) console.log(`  ${shallow} transaction(s) fewer than ${depth} blocks deep: left for the next scan.`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...): ${pending.locks.length} lock(s), ${pending.rejected.length} rejected, ${pending.young!.length} young. Take it to the cold machine; it skips locks already minted.`);
