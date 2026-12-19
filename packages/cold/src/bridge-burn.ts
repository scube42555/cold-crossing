// Cold: give bridged tUSDM back to the bridge, to be paid out on Cardano preprod (BRIDGE-DESIGN.md phase B4, step a).
// Offline. Calls bridge.compact's burn(coin, dest): the transaction creates a NEW coin of the bridged token for the
// contract, which burns it at once and records the request with `dest`, the Cardano address to pay, sealed to the
// operator (128 bytes; only the operator can read it). This wallet pays for the coin from its own bridged coins and
// takes change back, as cold-redeem does for wNIGHT. The sponsor submits it on Midnight Preview.
//
//   MIDNIGHT_NETWORK=preview
//   read -rs COLD_MNEMONIC; export COLD_MNEMONIC
//   node dist/bridge-burn.js <size: 1|10|100> <Cardano address of the bridge's network: addr1.../addr_test1..., or Byron Ddz.../Ae2...>
//        [--config bridge-config.json] [--feed cold-contract.feed.json] [--zswap-feed cold-zswap.feed.json]
//        [--keys prover-keys] [--bridge <folder with the bridge contract's files>] [--out tx.hex]
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { bridgePinsFor } from './bridgecontracts.js';
import { MAX_SEALED_PAYLOAD, bridgeIndexOf, sealToOperator } from './bridgeops.js';
import { CARDANO_NETWORKS, payableAddress } from './cardano.js';
import { buildContractCall } from './coldcontract.js';
import { balancesOf, planSpend, rebuildFromFeed, spendTtl } from './coldshielded.js';
import { NETWORK } from './config.js';
import { toHex } from './hex.js';
import { deriveAndWipe, readSeed } from './keys.js';
import { elapsed, localStamp } from './timefmt.js';
import { checkFinal, importCheckedContract, loadKeyFiles, proveCall, readContractFeed, sha256hex } from './wnightcold.js';
import { assertFeedFor, feedDeadline, inspectFeed } from './zswapfeed.js';
import { nameNote, takeName } from './recipientname.js';
import { sizeLabels, unitName } from './bridgeunit.js';
import { type BridgeNetworks, bridgeNetworksHere } from './bridgenet.js';

const startedAt = Date.now();
const argv = process.argv.slice(2);
let recipientName: string | undefined;
try {
  recipientName = takeName(argv);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  if (!v) throw new Error(`--${name} needs a value.`);
  argv.splice(i, 2);
  return v;
};
const configPath = flag('config', 'bridge-config.json');
const feedPath = flag('feed', 'cold-contract.feed.json');
const zswapFeedPath = flag('zswap-feed', 'cold-zswap.feed.json');
const keysDir = flag('keys', 'prover-keys');
const bridgeDir = flag('bridge', 'bridge');
const outPath = flag('out', 'tx.hex');
const [sizeText, cardanoAddress] = argv;
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
if (!sizeText || !cardanoAddress) stop('Usage: node dist/bridge-burn.js <size: one of the bridge sizes, e.g. 1|10|100> <Cardano address of the bridge network: addr1.../addr_test1..., or Byron Ddz.../Ae2...> [--zswap-feed <file>] [--feed <file>] [--bridge <dir>] [--out <file>]');

// ---- Untrusted inputs first, before any key is touched. ----
const now = new Date();
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (config?.kind !== 'bridge-config') stop(`${configPath} is not a bridge-config file.`);
let index = 0;
let pins: ReturnType<typeof bridgePinsFor>;
let nets: BridgeNetworks;
try {
  index = bridgeIndexOf(config);
  nets = bridgeNetworksHere(config, NETWORK, process.env.ALLOW_MAINNET === '1');
  pins = bridgePinsFor(nets.midnight, index);
} catch (e) {
  stop(`${configPath}: ${e instanceof Error ? e.message : String(e)}`);
}
const pinned = pins!.contracts[nets!.midnight]!;
if (config.midnight?.contractAddress !== pinned) stop(`${configPath} is not the config of bridge ${index}'s pinned contract ${pinned}.`);
const labels = sizeLabels(config.sizes);
const sizeIndex = labels.indexOf(sizeText!);
if (sizeIndex < 0) stop(`The size must be ${labels.join(', ')} (${unitName(config.cardano.asset)}): the bridge only takes its fixed sizes.`);
const amount = BigInt(config.sizes[sizeIndex]);
// The Cardano address to pay: an address of the bridge's Cardano network, sealed to the operator as its raw bytes.
let destBytes: Uint8Array;
try {
  // A Shelley key address, or a Byron-era one (Base58): checked here, sealed as raw bytes, paid by bridge-payout.
  destBytes = payableAddress(CSL, cardanoAddress!.trim(), nets!.cardano).to_bytes();
} catch (e) {
  stop(`${cardanoAddress}: not a ${CARDANO_NETWORKS[nets!.cardano].label} wallet address (${e instanceof Error ? e.message : String(e)}).`);
}
if (destBytes!.length > MAX_SEALED_PAYLOAD) stop(`That Cardano address is ${destBytes!.length} bytes: the bridge seals at most ${MAX_SEALED_PAYLOAD} (some old Byron addresses are longer). Pay a shorter address of the same wallet.`);
const sealed = sealToOperator(Uint8Array.from(Buffer.from(config.operator.encryptionPublicKeyHex, 'hex')), destBytes!);

const { feed, states, ageMinutes } = readContractFeed(feedPath, NETWORK, now, pins!);
const zfeed = inspectFeed(readFileSync(zswapFeedPath, 'utf8'));
assertFeedFor(zfeed, NETWORK);
const ttl = spendTtl(zfeed, now);
const files = await loadKeyFiles(keysDir, bridgeDir, pins!);
type BridgeModule = {
  Contract: new (w: object) => never;
  ledger: (s: unknown) => { size1: bigint; size2: bigint; size3: bigint; totalMinted: bigint };
  pureCircuits: { bridgeDomain(): Uint8Array };
};
const mod = await importCheckedContract<BridgeModule>(files);
const onChain = mod.ledger(R.ContractState.deserialize(states.contractState.serialize()).data);
if (![onChain.size1, onChain.size2, onChain.size3].includes(amount)) stop(`${amount} units is not one of the deployed contract's sizes.`);
if (amount > onChain.totalMinted) stop(`The contract has ${onChain.totalMinted} units out; a burn of ${amount} would be refused.`);
const color = R.rawTokenType(mod.pureCircuits.bridgeDomain(), states.address);

// ---- Keys, then the coins. ----
const keys = deriveAndWipe(readSeed('COLD'));
const zswap = ledgerV9.ZswapSecretKeys.fromSeed(keys.seeds.shielded);
const clearKeys = () => {
  try {
    zswap.clear();
  } catch {
    /* already cleared */
  }
};
process.on('exit', clearKeys);
process.on('SIGINT', () => process.exit(130));
let rebuilt;
try {
  rebuilt = rebuildFromFeed(ledgerV9, zswap, zfeed);
} catch (err) {
  clearKeys();
  throw err;
}
const have = balancesOf(rebuilt.coins).get(color);
let plan!: ReturnType<typeof planSpend>;
try {
  plan = planSpend(rebuilt.coins, color, amount);
} catch (e) {
  clearKeys();
  stop(`${e instanceof Error ? e.message : String(e)} (token ${color.slice(0, 8)}…: is the zswap feed for this wallet, with the mint that paid it?)`);
}

console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log(`Network:   ${nets!.label}`);
console.log(`Contract:  bridge ${index}, ${feed.contractAddress} (pinned; feed read ${ageMinutes.toFixed(0)} min ago; ${onChain.totalMinted} units out)`);
console.log(`Holds:     ${have?.total ?? 0n} units of the bridged token in ${have?.count ?? 0} coin(s), found in the zswap feed`);
console.log(`Burn:      ${amount} units (${sizeText} ${unitName(config.cardano.asset)}); spends ${plan.inputs.length} coin(s) (${plan.inputs.map((c) => c.value).join(' + ')}), change ${plan.change} back to this wallet`);
console.log(`Pay to:    ${cardanoAddress}${nameNote(recipientName)}  on ${CARDANO_NETWORKS[nets!.cardano].label} (sealed to the operator: only the operator reads it)`);
console.log(`Expires:   ${localStamp(ttl)}  (the zswap feed's root is valid until ${localStamp(feedDeadline(zfeed))})`);
console.log('Proving:   here, in WebAssembly: about 10 minutes on a fast laptop, 12 to 13 on Tails (12 min 39 s, 2026-12-14)');
console.log("Fee:       paid by the hot machine's sponsor wallet; the operator pays the Cardano side");
if (ageMinutes > 30) console.warn('WARNING:   the contract feed is over 30 minutes old. Any mint or burn since then makes this call fail (nothing is lost; make a new feed).');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount and the Cardano address above. Type BURN to build and prove: ');
rl.close();
if (answer.trim() !== 'BURN') {
  clearKeys();
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

let bytes: Uint8Array;
try {
  // The burn's coin: fresh, with a random nonce (its id in the contract's `burns`), created for the contract and burned by it.
  const coin = { nonce: new Uint8Array(randomBytes(32)), color: R.encodeRawTokenType(color), value: amount };
  const contract = new mod.Contract({ operatorSecret: (): never => { throw new Error('A burn does not need the operator.'); } });
  const built = await buildContractCall(ledgerV9 as never, R, contract as never, states as never, {
    circuitId: 'burn',
    args: [coin, sealed],
    coinPublicKey: zswap.coinPublicKey,
    encryptionPublicKey: zswap.encryptionPublicKey,
    networkId: NETWORK,
    ttl,
    now,
  }, sha256hex);
  // This wallet's part: spend the chosen coin(s), change back to itself, in the guaranteed section.
  let local = rebuilt.state;
  let offer: ledgerV9.ZswapOffer<ledgerV9.PreProof> | undefined;
  const add = (o: ledgerV9.ZswapOffer<ledgerV9.PreProof>) => (offer = offer ? offer.merge(o) : o);
  for (const c of plan.inputs) {
    const [next, input] = local.spend(zswap, c, 0, ttl);
    local = next;
    add(ledgerV9.ZswapOffer.fromInput(input));
  }
  if (plan.change > 0n) {
    add(ledgerV9.ZswapOffer.fromOutput(ledgerV9.ZswapOutput.new(ledgerV9.createShieldedCoinInfo(color, plan.change), 0, zswap.coinPublicKey, zswap.encryptionPublicKey)));
  }
  const unproven = (built.tx as unknown as ledgerV9.UnprovenTransaction).merge(ledgerV9.Transaction.fromParts(NETWORK, offer));
  const p0 = Date.now();
  console.log(`Proving (started ${localStamp(new Date())}); the machine is busy until it finishes...`);
  const bound = (await proveCall(unproven, files, states.address, [], pins!)).bind();
  console.log(`Proved in ${elapsed(Date.now() - p0)}.`);
  checkFinal(bound, NETWORK);
  bytes = bound.serialize();
} catch (err) {
  console.error(`Failed: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
  process.exit(1);
} finally {
  clearKeys();
}
if (Date.now() >= ttl.getTime()) stop(`Proving finished after the expiry (${localStamp(ttl)}). Nothing was written; make new feeds and try again.`);
writeFileSync(outPath, toHex(bytes!), { mode: 0o600 });
console.log(`Wrote ${outPath} (${bytes!.length} bytes, sha256 ${sha256hex(bytes!)}): zswap proofs verify and the shielded part balances; the contract's proof is checked by the node.`);
console.log(`Take it to the hot machine: MIDNIGHT_NETWORK=${NETWORK} sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
