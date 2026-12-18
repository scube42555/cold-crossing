// Hot: split the bridge's fee wallet into several coins (OPTICAL-DESIGN.md G8). A payout held for later spends a fee
// coin of its own, so a tranche of N payouts signed ahead needs N coins there; today the wallet usually has one.
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-fee-split.js [--count 4] [--each 3] [--config bridge-config.json]
// --each is in ADA. Spends every plain ADA coin of the fee wallet and pays only back to it: the hot share signs it
// alone (the fee wallet is its address). No cold step. After a typed SUBMIT, submits through Demeter and waits for it.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { assemblePayout, buildFeeSplit, signPayout } from './bridgepayout.js';
import type { CardanoParams } from './cardano.js';
import { demeter, tip, utxosAt } from './demeter.js';
import { localStamp } from './timefmt.js';
import { netsOfConfig } from './bridgenetcli.js';
import { CARDANO_NETWORKS } from './cardano.js';

const flag = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const stop = (why: string, code = 1): never => {
  console.error(why);
  process.exit(code);
};
const configFile = flag('config', 'bridge-config.json');
const count = Number(flag('count', '4'));
const eachText = flag('each', '3');
if (!/^\d{1,4}(\.\d{1,6})?$/.test(eachText)) stop('--each is ADA, for example 3 or 2.5.', 2);
const [whole, frac = ''] = eachText.split('.');
const each = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config.kind !== 'bridge-config') stop(`${configFile} is not a bridge-config file.`, 2);
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase.', 2);
const hot = deriveHotShare(CSL, phrase!, bridgeIndexOf(config), nets.cardano);
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) stop(`This phrase is not the bridge's hot share (its key hash is not the one in ${configFile}).`);

const d = demeter(nets.cardano);
const [params, t, utxos] = await Promise.all([d.get<CardanoParams>('/epochs/latest/parameters'), tip(d), utxosAt(d, hot.address)]);
const plain = utxos.filter((u) => u.plain);
let built: ReturnType<typeof buildFeeSplit>;
try {
  built = buildFeeSplit(CSL, { params, feeAddress: hot.address, feeUtxos: plain, count, each, ttlSlot: t.slot + 30 * 60 });
} catch (e) {
  stop(e instanceof Error ? e.message : String(e));
}
const ada = (l: bigint) => `${(Number(l) / 1e6).toFixed(6)} ADA`;
console.log(`Network:  ${CARDANO_NETWORKS[nets.cardano].label}`);
console.log(`Fee wallet: ${hot.address}`);
console.log(`  now:    ${plain.length} plain coin(s), ${ada(built!.spent)}`);
console.log(`  after:  ${count} coin(s) of ${ada(each)} and ${ada(built!.spent - BigInt(count) * each - built!.fee)} change, all back to the fee wallet`);
console.log(`  fee:    ${ada(built!.fee)}`);
const { signedHex, txHashHex } = assemblePayout(CSL, built!.txHex, [signPayout(CSL, built!.txHex, hot.paymentKey)]);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(`Submit to ${CARDANO_NETWORKS[nets.cardano].label} through Demeter (${d.host})? Type SUBMIT: `);
rl.close();
if (answer.trim() !== 'SUBMIT') stop('Cancelled. Nothing was submitted.');
const id = await d.submit(Buffer.from(signedHex, 'hex'));
console.log(`Submitted ${id} (${id === txHashHex ? 'as built' : 'WARNING: not the hash built'}).`);
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 10_000));
  const seen = await d.get<{ block_height: number; block_time: number } | null>(`/txs/${id}`, { notFound: null });
  if (seen) {
    console.log(`On chain: block ${seen.block_height}, ${localStamp(new Date(seen.block_time * 1000))}. The fee wallet now has ${count + 1} coin(s).`);
    process.exit(0);
  }
}
console.log('Not seen on chain within 10 minutes. It may still land before it expires.');
