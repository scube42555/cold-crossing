// Hot: find the bridges of the two phrases again, from public Cardano data alone, when the bridge files are lost.
// Cardano preprod unless --cardano mainnet (needs ALLOW_MAINNET=1); each registration says its Midnight network.
//   on the cold machine:  cold:bridge-operator --count 20          -> bridge-operators.json (public; bridges 0 to 19)
//   here:                 read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC
//                         node dist/bridge-discover.js [bridge-operators.json] [--gap 5] [--cardano preprod|mainnet] [--write]
// For each bridge number N in the list it makes the lock address (the hot share of N from the hot phrase, the cold
// share of N from the list) and the fee wallet (the hot share's own address), and reads their history through Demeter:
// any transaction at either means bridge N was used. It stops after --gap unused numbers in a row past the last used
// one. For each bridge used it shows its registration (hot:bridge-register; only one sent from the fee wallet counts),
// what the lock address holds now, and, without a registration, the tokens it has received. With --write, each
// registered bridge gets a folder bridge-<N>/ with its bridge-operator.json and a rebuilt bridge-config.json (existing
// files are never overwritten). Reads only public data; signs and submits nothing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { pinnedBridgeIndex } from './bridgecontracts.js';
import {
  REGISTRATION_METADATA_LABEL,
  type BridgeRegistration,
  bridgeConfigOf,
  checkOperatorPublicList,
  deriveHotShare,
  lockScript,
  registrationFromMetadata,
  registrationProblem,
} from './bridgeops.js';
import { amountText, assetNameText } from './cardano.js';
import { addressHistory, demeter, txMetadata, txUtxos, utxosAt } from './demeter.js';
import { localStamp } from './timefmt.js';
import { netsOfFlags } from './bridgenetcli.js';
import { bridgeNetworks } from './bridgenet.js';
import { CARDANO_NETWORKS } from './cardano.js';
import { isAda } from './bridgeunit.js';

const args = process.argv.slice(2);
const gi = args.indexOf('--gap');
const gapText = gi >= 0 ? args[gi + 1] : '5';
const write = args.includes('--write');
const listFile = args.find((a, i) => !a.startsWith('--') && (gi < 0 || i !== gi + 1)) ?? 'bridge-operators.json';
const stop = (why: string, code = 1): never => {
  console.error(why);
  process.exit(code);
};
if (!/^\d{1,3}$/.test(gapText ?? '') || Number(gapText) < 1) stop('--gap is a whole number from 1 to 999: how many unused bridge numbers in a row end the scan.', 2);
const gap = Number(gapText);
if (!existsSync(listFile)) stop(`${listFile} is not here. Write it on the cold machine with: cold:bridge-operator --count 20`, 2);
let ops: ReturnType<typeof checkOperatorPublicList>;
try {
  ops = checkOperatorPublicList(JSON.parse(readFileSync(listFile, 'utf8')));
} catch (e) {
  stop(`${listFile}: ${e instanceof Error ? e.message : String(e)}`, 2);
}
const phrase = process.env.BRIDGE_HOT_MNEMONIC?.trim().split(/\s+/).join(' ');
delete process.env.BRIDGE_HOT_MNEMONIC;
if (!phrase || !validateMnemonic(phrase, wordlist)) stop('BRIDGE_HOT_MNEMONIC is not set or not a valid phrase. Set it with: read -rs BRIDGE_HOT_MNEMONIC; export BRIDGE_HOT_MNEMONIC', 2);

const cardano = netsOfFlags().cardano;
const d = demeter(cardano);
console.log(`${CARDANO_NETWORKS[cardano].label}, through Demeter (${d.host}). Bridges ${ops![0]!.bridgeIndex} to ${ops!.at(-1)!.bridgeIndex} of these phrases, stopping after ${gap} unused in a row.`);
const tokenName = (unit: string) => (isAda(unit) ? 'ADA itself' : `${unit.slice(0, 8)}….${assetNameText(unit.slice(56))}`);
let unusedRun = 0;
let lastChecked = -1;
const found: number[] = [];
let written = 0;
for (const op of ops!) {
  if (unusedRun >= gap) break;
  const n = op.bridgeIndex;
  lastChecked = n;
  const hot = deriveHotShare(CSL, phrase!, n, cardano);
  let lock: ReturnType<typeof lockScript>;
  try {
    lock = lockScript(CSL, hot.paymentKeyHashHex, op.coldShareKeyHashHex, cardano);
  } catch (e) {
    stop(`Bridge ${n}: ${e instanceof Error ? e.message : String(e)} Is BRIDGE_HOT_MNEMONIC the operator phrase by mistake?`);
  }
  const [lockTxs, feeTxs] = await Promise.all([addressHistory(d, lock!.address, 1000), addressHistory(d, hot.address, 1000)]);
  if (lockTxs.length === 0 && feeTxs.length === 0) {
    console.log(`\nBridge ${n}: never used (no transaction at its lock address or fee wallet).`);
    unusedRun++;
    continue;
  }
  unusedRun = 0;
  found.push(n);
  console.log(`\nBridge ${n}: USED`);
  console.log(`  Lock address: ${lock!.address}  (${lockTxs.length} transaction(s))`);
  console.log(`  Fee wallet:   ${hot.address}  (${feeTxs.length} transaction(s))`);

  // Registrations: label 8547 in a transaction spending from the fee wallet. The latest one counts.
  const regs: { r: BridgeRegistration; txHash: string; at: number }[] = [];
  for (const h of feeTxs) {
    const m = (await txMetadata(d, h.tx_hash)).find((x) => x.label === String(REGISTRATION_METADATA_LABEL));
    if (!m) continue;
    let r: BridgeRegistration;
    try {
      r = registrationFromMetadata(m.json_metadata);
    } catch (e) {
      console.log(`  Ignored:      ${h.tx_hash.slice(0, 16)}… has label 8547 metadata that is not a registration (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    const fromFee = (await txUtxos(d, h.tx_hash)).inputs.some((i) => i.address === hot.address);
    const problem = registrationProblem(r, n, lock!.scriptHashHex, fromFee);
    if (problem) console.log(`  Ignored:      registration ${h.tx_hash.slice(0, 16)}…: ${problem}`);
    else regs.push({ r, txHash: h.tx_hash, at: h.block_time });
  }
  const reg = regs.at(-1);
  if (regs.length > 1) console.log(`  Note:         ${regs.length} registrations; the latest counts.`);

  const utxos = await utxosAt(d, lock!.address);
  const held = new Map<string, bigint>();
  for (const u of utxos) for (const a of u.amount) held.set(a.unit, (held.get(a.unit) ?? 0n) + BigInt(a.quantity));
  console.log(`  Holds now:    ${utxos.length === 0 ? 'nothing' : `${amountText(held)} in ${utxos.length} coin(s)`}`);

  let regNets: ReturnType<typeof bridgeNetworks> | undefined;
  if (reg) {
    try {
      regNets = bridgeNetworks(cardano, reg.r.midnightNetwork, process.env.ALLOW_MAINNET === '1');
    } catch (e) {
      console.log(`  Ignored:      registration ${reg.txHash.slice(0, 16)}…: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (reg && regNets) {
    const pinnedAs = pinnedBridgeIndex(regNets.midnight, reg.r.contractAddress);
    console.log(`  Registered:   ${reg.txHash} (${localStamp(new Date(reg.at * 1000))})`);
    console.log(`  Token:        ${reg.r.asset}  (${tokenName(reg.r.asset)})`);
    console.log(`  Sizes:        ${reg.r.sizes.join(' / ')} units`);
    console.log(`  Contract:     ${reg.r.contractAddress} on Midnight ${regNets.midnight}  (${pinnedAs === n ? `pinned as bridge ${n} in this build` : pinnedAs === undefined ? 'NOT pinned in this build' : `pinned as bridge ${pinnedAs} in this build: a mismatch`})`);
    for (const unit of held.keys()) {
      if (unit !== 'lovelace' && unit !== reg.r.asset) console.log(`  WARNING:      the lock address also holds ${tokenName(unit)}, which is not this bridge's token.`);
    }
    if (write) {
      const dir = `bridge-${n}`;
      mkdirSync(dir, { recursive: true });
      const config = bridgeConfigOf(op, hot.paymentKeyHashHex, lock!, reg.r.asset, reg.r.sizes, { contractAddress: reg.r.contractAddress, tokenColorHex: reg.r.tokenColorHex }, regNets);
      const files: [string, unknown][] = [
        ['bridge-operator.json', { kind: op.kind, version: op.version, bridgeIndex: n, operatorCommitmentHex: op.operatorCommitmentHex, encryptionPublicKeyHex: op.encryptionPublicKeyHex, coldShareKeyHashHex: op.coldShareKeyHashHex }],
        ['bridge-config.json', config],
      ];
      for (const [name, value] of files) {
        const path = join(dir, name);
        if (existsSync(path)) console.log(`  Kept:         ${path} (it exists; compare it with: node dist/bridge-discover.js without --write)`);
        else {
          writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
          written++;
          console.log(`  Wrote:        ${path}`);
        }
      }
    }
  } else {
    // No registration: the tokens the lock address has received tell which token it bridged; the contract is unknown.
    const seen = new Set<string>();
    for (const h of lockTxs.slice(0, 200)) {
      for (const o of (await txUtxos(d, h.tx_hash)).outputs) if (o.address === lock!.address) for (const a of o.amount) if (a.unit !== 'lovelace') seen.add(a.unit);
    }
    console.log(`  Registered:   NO. Its Midnight contract cannot be found from the phrases.`);
    console.log(`  Tokens seen:  ${seen.size === 0 ? 'none' : [...seen].map((u) => `${u}  (${tokenName(u)})`).join('\n                ')}`);
    console.log('  Next:         if its bridge-config.json still exists anywhere, run hot:bridge-register with it now.');
  }
}
console.log(`\nChecked bridges ${ops![0]!.bridgeIndex} to ${lastChecked}. Used: ${found.length === 0 ? 'none' : found.join(', ')}.`);
if (unusedRun < gap && lastChecked === ops!.at(-1)!.bridgeIndex) {
  console.log(`The list ended before ${gap} unused bridges in a row: write a longer one (cold:bridge-operator --count ${ops!.at(-1)!.bridgeIndex + 1 + gap * 2}) and run this again.`);
} else {
  const next = found.length === 0 ? 0 : Math.max(...found) + 1;
  console.log(`The next new bridge is number ${next} (cold:bridge-operator --index ${next}).`);
}
if (written > 0) {
  console.log('In each bridge-<N>/ folder: the relay rebuilds bridge-pending.json and the feeds; the contract and its state are on chain.');
  console.log('A rebuilt config needs its contract pinned in this build (npm run pin:bridge bridge-<N>/bridge-config.json, rebuild).');
}
