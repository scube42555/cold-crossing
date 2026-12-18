// Read-only: what a Cardano address holds, through Demeter (preprod for addr_test1..., mainnet for addr1... with
// ALLOW_MAINNET=1). Checks that network's Demeter settings, too.
//   node dist/cardano-balance.js <addr...>
import { CARDANO_NETWORKS, amountText, assetNameText, networkOfAddressText } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { localStamp } from './timefmt.js';

const address = process.argv[2];
let network: ReturnType<typeof networkOfAddressText>;
try {
  network = networkOfAddressText(address, process.env.ALLOW_MAINNET === '1');
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
if (!network) {
  console.error('Usage: node dist/cardano-balance.js <addr...>   (addr_test1... Cardano preprod, addr1... mainnet)');
  process.exit(2);
}
const d = demeter(network);
console.log(`Network:  ${CARDANO_NETWORKS[network].label}, through Demeter (${d.host})`);
const t = await tip(d);
console.log(`Tip:      block ${t.height}, slot ${t.slot}, ${localStamp(new Date(t.time * 1000))}`);
const utxos = await utxosAt(d, address);
console.log(`Address:  ${address}`);
const total = new Map<string, bigint>();
for (const u of utxos) {
  const m = new Map<string, bigint>();
  for (const a of u.amount) {
    m.set(a.unit, BigInt(a.quantity));
    total.set(a.unit, (total.get(a.unit) ?? 0n) + BigInt(a.quantity));
  }
  console.log(`  ${u.txHash.slice(0, 16)}…#${u.index}  ${amountText(m)}${u.plain ? '' : '  (has a datum or script: not spent by these scripts)'}`);
}
const units = [...total.keys()].filter((u) => u !== 'lovelace');
if (units.length > 0) {
  console.log('Tokens (full units: policy id + asset name, as --asset takes them):');
  for (const unit of units) console.log(`  ${unit}  ${assetNameText(unit.slice(56))}`);
}
console.log(utxos.length === 0 ? 'Holds:    nothing' : `Holds:    ${amountText(total)} in ${utxos.length} coin(s)`);
