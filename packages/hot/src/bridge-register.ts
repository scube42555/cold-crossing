// Hot: record a deployed bridge on Cardano preprod, so it can be found again from the two phrases alone
// (core/bridgeops.ts, "a bridge's registration"; hot:bridge-discover reads it).
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-register.js [--config bridge-config.json] [--again]
// Run it once per bridge, after npm run bridge:deploy, npm run pin:bridge and funding the fee wallet. It sends 1 tADA
// from the bridge's fee wallet back to itself, with label 8547 metadata naming the bridge number, its lock script, its
// Cardano token, its sizes, and its Midnight contract and token color: everything in bridge-config.json that the phrases
// cannot give. Signed by the hot share alone (it is the fee wallet's key); costs one Cardano fee (about 0.18 tADA).
// Public: the fee wallet already pays every payout from the same lock address, so this links nothing new.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { pinnedBridgeIndex } from './bridgecontracts.js';
import {
  REGISTRATION_METADATA_LABEL,
  bridgeIndexOf,
  deriveHotShare,
  lockScript,
  registrationFromMetadata,
  registrationMetadata,
  registrationProblem,
  type BridgeRegistration,
} from './bridgeops.js';
import { type CardanoParams, assembleTransfer, assetNameText, buildTransfer, describeUnsigned, signTransfer } from './cardano.js';
import { addressHistory, demeter, tip, txMetadata, txUtxos, utxosAt } from './demeter.js';
import { localStamp } from './timefmt.js';
import { isAda } from './bridgeunit.js';
import { netsOfConfig } from './bridgenetcli.js';
import { CARDANO_NETWORKS } from './cardano.js';

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configFile = ci >= 0 ? args[ci + 1]! : 'bridge-config.json';
const again = args.includes('--again');
const stop = (why: string, code = 1): never => {
  console.error(why);
  process.exit(code);
};
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config?.kind !== 'bridge-config' || !/^[0-9a-f]{64}$/.test(config.midnight?.contractAddress ?? '') || !/^[0-9a-f]{64}$/.test(config.midnight?.tokenColorHex ?? '')) {
  stop(`${configFile} is not a bridge-config file with a deployed contract and its token color (run npm run bridge:deploy first).`, 2);
}
let index = 0;
try {
  index = bridgeIndexOf(config);
} catch (e) {
  stop(`${configFile}: ${e instanceof Error ? e.message : String(e)}`, 2);
}
if (pinnedBridgeIndex(nets.midnight, config.midnight.contractAddress) !== index) {
  stop(`${configFile}'s contract is not pinned as bridge ${index}. Run npm run pin:bridge with this config and rebuild first: a registration is permanent.`, 2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC', 2);
const hot = deriveHotShare(CSL, phrase!, index, nets.cardano);
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) stop(`This phrase's bridge ${index} hot share is not the one in ${configFile}.`);
const lock = lockScript(CSL, hot.paymentKeyHashHex, config.cardano.coldShareKeyHashHex, nets.cardano);
if (lock.address !== config.cardano.lockAddress || lock.scriptHex !== config.cardano.lockScriptHex) stop(`${configFile}'s lock address is not the one its two shares make.`);

const registration: BridgeRegistration = {
  bridgeIndex: index,
  lockScriptHashHex: lock.scriptHashHex,
  asset: config.cardano.asset,
  sizes: config.sizes,
  midnightNetwork: nets.midnight,
  contractAddress: config.midnight.contractAddress,
  tokenColorHex: config.midnight.tokenColorHex,
};
const metadata = registrationMetadata(registration);

const d = demeter(nets.cardano);
// Registered already? Look through the fee wallet's own transactions.
for (const h of await addressHistory(d, hot.address)) {
  const m = (await txMetadata(d, h.tx_hash)).find((x) => x.label === String(REGISTRATION_METADATA_LABEL));
  if (!m) continue;
  let r: BridgeRegistration;
  try {
    r = registrationFromMetadata(m.json_metadata);
  } catch {
    continue;
  }
  const fromFee = (await txUtxos(d, h.tx_hash)).inputs.some((i) => i.address === hot.address);
  if (registrationProblem(r, index, lock.scriptHashHex, fromFee)) continue;
  const same = r.contractAddress === registration.contractAddress && r.asset === registration.asset && r.tokenColorHex === registration.tokenColorHex && r.sizes.join() === registration.sizes.join();
  console.log(`Bridge ${index} is registered already: ${h.tx_hash} (block ${h.block_height}, ${localStamp(new Date(h.block_time * 1000))})${same ? ', with these same values.' : ', with OTHER values.'}`);
  if (!again) stop(same ? 'Nothing to do.' : 'Give --again to register these values; bridge-discover then uses the latest registration.', same ? 0 : 1);
}

const [params, t, utxos] = await Promise.all([d.get<CardanoParams>('/epochs/latest/parameters'), tip(d), utxosAt(d, hot.address)]);
if (utxos.length === 0) stop(`The fee wallet ${hot.address} holds nothing: fund it first (hot:bridge-fee-wallet shows it).`);
const u = buildTransfer(CSL, {
  params,
  utxos,
  from: hot.address,
  to: hot.address,
  lovelace: 1_000_000n,
  metadata: { label: REGISTRATION_METADATA_LABEL, value: metadata },
  ttlSlot: t.slot + 30 * 60,
  network: nets.cardano, // the bridge's own Cardano network (it was left to the preprod default before 2026-12-19)
});
console.log(`${CARDANO_NETWORKS[nets.cardano].label}, through Demeter (${d.host}). Registration of bridge ${index}, from its fee wallet back to itself:`);
for (const l of describeUnsigned(CSL, u)) console.log(`  ${l}`);
console.log(`  Records:  bridge ${index}, lock ${config.cardano.lockAddress}`);
console.log(isAda(registration.asset) ? '            ADA itself (lovelace)' : `            token ${assetNameText(registration.asset.slice(56))}: policy ${registration.asset.slice(0, 56)}, name ${registration.asset.slice(56)}`);
console.log(`            sizes ${registration.sizes.join(' / ')} units`);
console.log(`            Midnight ${nets.midnight} contract ${registration.contractAddress}, token color ${registration.tokenColorHex}`);
const { signedHex, txHashHex } = assembleTransfer(CSL, u, [signTransfer(CSL, u, hot)]);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('This is public and permanent. Submit it? Type SUBMIT: ');
rl.close();
if (answer.trim() !== 'SUBMIT') stop('Cancelled. Nothing was submitted.');
const id = await d.submit(Buffer.from(signedHex, 'hex'));
console.log(`Submitted ${id} (${id === txHashHex ? 'as built' : 'WARNING: not the hash built'}).`);
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 10_000));
  const seen = await d.get<{ block_height: number; block_time: number } | null>(`/txs/${id}`, { notFound: null });
  if (seen) {
    console.log(`On chain: block ${seen.block_height}, ${localStamp(new Date(seen.block_time * 1000))}. hot:bridge-discover will find bridge ${index} from the phrases.`);
    process.exit(0);
  }
}
console.log('Not seen on chain within 10 minutes. It may still land before it expires (30 minutes); run this again later to check.');
