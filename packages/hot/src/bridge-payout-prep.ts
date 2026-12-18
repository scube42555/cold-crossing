// Hot: gather what the cold operator needs to build a payout (BRIDGE-DESIGN.md phase B4, step c). Public data only,
// through Demeter: the lock address's coins, the fee wallet's coins, the protocol parameters, the tip, and every earlier
// payout's sealed burn id (label 8546), so the operator never pays a burn twice. Writes bridge-payout-input.json.
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC      (only to find the fee wallet's address)
//   node dist/bridge-payout-prep.js [--config bridge-config.json] [--out bridge-payout-input.json] [--held-dir held-tranches]
// G8: it also reports the payouts held for later that this machine keeps (every bridge-tranche file in --held-dir; the
// optical helper files each tranche there), unless on Cardano already or expired by the tip. The cold side keeps only
// those signed by its own cold share; with them it rebuilds a bridge-held.json it lost.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { type PayoutInput, PAYOUT_METADATA_LABEL, payoutWindow, sealedFromPayoutMetadata } from './bridgepayout.js';
import { parseTranche } from './bridgetranche.js';
import { type CardanoParams, amountText } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { sha256hex } from './mqr.js';
import { netsOfConfig } from './bridgenetcli.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const configFile = flag('config', 'bridge-config.json');
const out = flag('out', 'bridge-payout-input.json');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config.kind !== 'bridge-config' || !config.midnight?.contractAddress) {
  console.error(`${configFile} is not a bridge-config file with a deployed contract.`);
  process.exit(2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase (it names the fee wallet).');
  process.exit(2);
}
const hot = deriveHotShare(CSL, phrase, bridgeIndexOf(config), nets.cardano);
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) {
  console.error(`This phrase is not the bridge's hot share (its key hash is not the one in ${configFile}).`);
  process.exit(1);
}
const lockAddress: string = config.cardano.lockAddress;
const d = demeter(nets.cardano);
const [params, t, lockUtxos, feeUtxos] = await Promise.all([
  d.get<CardanoParams>('/epochs/latest/parameters'),
  tip(d),
  utxosAt(d, lockAddress),
  utxosAt(d, hot.address),
]);
type AddrTx = { tx_hash: string };
const history: AddrTx[] = [];
for (let page = 1; page <= 100; page++) {
  const batch = await d.get<AddrTx[]>(`/addresses/${lockAddress}/transactions?order=asc&page=${page}`, { notFound: [] });
  history.push(...batch);
  if (batch.length < 100) break;
}
const payouts: PayoutInput['payouts'] = [];
for (const h of history) {
  const md = await d.get<{ label: string; json_metadata: unknown }[]>(`/txs/${h.tx_hash}/metadata`, { notFound: [] });
  const m = md.find((x) => x.label === String(PAYOUT_METADATA_LABEL));
  if (!m) continue;
  try {
    payouts.push({ txHash: h.tx_hash, sealedHex: Buffer.from(sealedFromPayoutMetadata(m.json_metadata)).toString('hex') });
  } catch {
    console.warn(`  ${h.tx_hash.slice(0, 16)}…: label 8546 that is not a bridge payout; ignored.`);
  }
}
// The held payouts this machine keeps: those that can still land (not on Cardano, window not past the tip).
const heldDir = flag('held-dir', 'held-tranches');
const onCardano = new Set(payouts.map((p) => p.txHash));
const held: NonNullable<PayoutInput['held']> = [];
const seen = new Set<string>();
if (existsSync(heldDir)) {
  for (const name of readdirSync(heldDir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      for (const p of parseTranche(readFileSync(join(heldDir, name), 'utf8')).payouts) {
        const id = CSL.FixedTransaction.from_hex(p.txHex).transaction_hash().to_hex();
        const w = payoutWindow(CSL, p.txHex);
        if (onCardano.has(id) || seen.has(id) || w.ttlSlot === undefined || t.slot > w.ttlSlot) continue;
        seen.add(id);
        held.push({ txHex: p.txHex, coldWitnessHex: p.coldWitnessHex });
      }
    } catch (e) {
      console.warn(`  ${join(heldDir, name)}: ${e instanceof Error ? e.message : String(e)}; not reported.`);
    }
  }
}
const strip = (u: Awaited<ReturnType<typeof utxosAt>>[number]) => ({ txHash: u.txHash, index: u.index, address: u.address, amount: u.amount });
const input: PayoutInput = {
  kind: 'bridge-payout-input',
  version: 1,
  contractAddress: config.midnight.contractAddress,
  lockAddress,
  lockScriptHex: config.cardano.lockScriptHex,
  asset: config.cardano.asset,
  feeAddress: hot.address,
  // Only the parameters a payout uses: the full set (cost models and more) is tens of kilobytes of QR frames.
  params: {
    min_fee_a: params.min_fee_a,
    min_fee_b: params.min_fee_b,
    max_tx_size: params.max_tx_size,
    max_val_size: params.max_val_size,
    key_deposit: params.key_deposit,
    pool_deposit: params.pool_deposit,
    coins_per_utxo_size: params.coins_per_utxo_size,
    min_fee_ref_script_cost_per_byte: params.min_fee_ref_script_cost_per_byte ?? null,
  },
  tipSlot: t.slot,
  lockUtxos: lockUtxos.filter((u) => u.plain).map(strip),
  feeUtxos: feeUtxos.filter((u) => u.plain).map(strip),
  payouts,
  held,
};
const text = JSON.stringify(input, null, 2) + '\n';
writeFileSync(out, text);
const sum = (us: typeof input.lockUtxos) => {
  const m = new Map<string, bigint>();
  for (const u of us) for (const a of u.amount) m.set(a.unit, (m.get(a.unit) ?? 0n) + BigInt(a.quantity));
  return amountText(m);
};
console.log(`Lock address: ${input.lockUtxos.length} coin(s), ${sum(input.lockUtxos)}`);
console.log(`Fee wallet:   ${hot.address}: ${input.feeUtxos.length} coin(s), ${sum(input.feeUtxos)}`);
console.log(`Payouts so far: ${payouts.length} (their burn ids are sealed; the operator reads them). Tip slot ${t.slot}.`);
if (held.length) console.log(`Held for later: ${held.length} payout(s) kept here (${heldDir}/), reported so the cold side does not pay their burns again.`);
console.log(`Wrote ${out} (${text.length} bytes, SHA-256 ${sha256hex(Buffer.from(text)).slice(0, 16)}...). Take it to the cold machine with a fresh contract feed.`);
