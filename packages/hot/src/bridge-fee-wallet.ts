// Hot: the bridge's fee wallet on the config's Cardano network (BRIDGE-DESIGN.md phase B4, step b): the hot share's own key address.
// It pays the payouts' Cardano fees and tops up their minimum ADA; its key is the hot share, so one hot signature covers
// both its input and the lock script's hot half. Prints its address and what it holds (through Demeter); fund it from
// another wallet with some ADA (tADA on a test network; about 10 covers many payouts). It must hold no bridged tokens.
//   read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//   node dist/bridge-fee-wallet.js [--config bridge-config.json]
import { readFileSync } from 'node:fs';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bridgeIndexOf, deriveHotShare } from './bridgeops.js';
import { amountText } from './cardano.js';
import { demeter, utxosAt } from './demeter.js';
import { isAda } from './bridgeunit.js';
import { netsOfConfig } from './bridgenetcli.js';

const i = process.argv.indexOf('--config');
const configFile = i > 0 ? process.argv[i + 1]! : 'bridge-config.json';
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const nets = netsOfConfig(config, configFile);
if (config.kind !== 'bridge-config') {
  console.error(`${configFile} is not a bridge-config file.`);
  process.exit(2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) {
  console.error('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC');
  process.exit(2);
}
const hot = deriveHotShare(CSL, phrase, bridgeIndexOf(config), nets.cardano);
if (hot.paymentKeyHashHex !== config.cardano.hotShareKeyHashHex) {
  console.error(`This phrase is not the bridge's hot share: its key hash is not the one in ${configFile}.`);
  process.exit(1);
}
console.log(`Fee wallet:  ${hot.address}`);
console.log(`             (the hot share's own address; fund it with ${nets.mainnet ? 'ADA' : 'tADA'} from another wallet)`);
const d = demeter(nets.cardano);
const utxos = await utxosAt(d, hot.address);
const total = new Map<string, bigint>();
for (const u of utxos) for (const a of u.amount) total.set(a.unit, (total.get(a.unit) ?? 0n) + BigInt(a.quantity));
console.log(`Holds:       ${utxos.length === 0 ? 'nothing yet' : `${amountText(total)} in ${utxos.length} coin(s)`}`);
if (!isAda(config.cardano.asset) && [...total.keys()].some((u) => u === config.cardano.asset)) console.warn('WARNING:     it holds the bridged token; payouts take tokens only from the lock address.');
