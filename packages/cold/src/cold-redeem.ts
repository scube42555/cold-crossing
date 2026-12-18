// Run on the COLD machine, offline. Redeems wNIGHT for NIGHT: calls wnight's redeem(coin, recipient), which takes a NEW
// wNIGHT coin created for the contract in this transaction, burns it, and pays the same amount of NIGHT from the contract
// to an unshielded address. This wallet pays for that coin from its own wNIGHT and takes change back.
//
// Usage: node dist/cold-redeem.js <amount> [<recipient mn_addr_...>] [--feed <file>] [--zswap-feed <file>] [--keys <dir>] [--wnight <dir>] [--out <file>]
//   amount: wNIGHT's smallest unit (1 wNIGHT = 1,000,000), paid out as the same number of STAR. Recipient: this
//   wallet's own unshielded address unless given. Defaults: cold-contract.feed.json (hot-contract-feed),
//   cold-zswap.feed.json (hot-zswap-feed), prover-keys/, wnight/, tx.hex
//
// The coins are rebuilt from the zswap feed with this wallet's keys (as cold-shielded-transfer does). The call is built
// from the contract feed with compact-runtime against the pinned contract, this wallet's spend and change are added in
// the same guaranteed section, and everything is proved here: about 9 to 11 minutes on a fast laptop, 11 1/2 to 13 on
// the Tails laptop. Nothing unshielded is signed: the NIGHT comes from the contract. sponsor-submit adds the DUST fee.
import { NETWORK, NETWORK_ID } from './config.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { MidnightBech32m, UnshieldedAddress } from '@midnightntwrk/wallet-sdk';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import { deriveAndWipe, readSeed } from './keys.js';
import { toHex } from './hex.js';
import { formatNight } from './txinfo.js';
import { elapsed, localStamp } from './timefmt.js';
import { assertFeedFor, feedDeadline, inspectFeed } from './zswapfeed.js';
import { balancesOf, planSpend, rebuildFromFeed, spendTtl } from './coldshielded.js';
import { buildContractCall } from './coldcontract.js';
import { checkFinal, loadContract, loadKeyFiles, proveCall, readContractFeed, sha256hex, wnightColor } from './wnightcold.js';
import { nameNote, takeName } from './recipientname.js';

const startedAt = Date.now();
const argv = process.argv.slice(2);
let recipientName: string | undefined;
try {
  recipientName = takeName(argv);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (!v) throw new Error(`${name} needs a value.`);
  argv.splice(i, 2);
  return v;
};
const feedPath = flag('--feed') ?? 'cold-contract.feed.json';
const zswapFeedPath = flag('--zswap-feed') ?? 'cold-zswap.feed.json';
const keysDir = flag('--keys') ?? 'prover-keys';
const wnightDir = flag('--wnight') ?? 'wnight';
const outPath = flag('--out') ?? 'tx.hex';
const [amountText, recipientArg] = argv;
if (!amountText || !/^[1-9][0-9]*$/.test(amountText)) {
  throw new Error('Usage: node dist/cold-redeem.js <amount, digits only> [<recipient mn_addr_...>] [--feed <file>] [--zswap-feed <file>] [--keys <dir>] [--wnight <dir>] [--out <file>]\n  1 wNIGHT = 1,000,000; it pays out the same number of STAR.');
}
const amount = BigInt(amountText);

// ---- Untrusted inputs first, before any key is touched. ----
const now = new Date();
const { feed, states, ageMinutes } = readContractFeed(feedPath, NETWORK, now);
const zfeed = inspectFeed(readFileSync(zswapFeedPath, 'utf8'));
assertFeedFor(zfeed, NETWORK);
const ttl = spendTtl(zfeed, now); // inside the zswap root's lifetime; refuses a feed already too old by this clock
const recipientHex = recipientArg ? MidnightBech32m.parse(recipientArg.trim()).decode(UnshieldedAddress, NETWORK_ID).hexString : undefined;
const files = await loadKeyFiles(keysDir, wnightDir);
const { contract, wnightDomain } = await loadContract(files);
const color = wnightColor(wnightDomain, states.address);

// ---- Keys, then the coins. ----
const keys = deriveAndWipe(readSeed('COLD'));
const ownAddress = keys.unshieldedKeystore.getBech32Address().asString();
const ownHex = MidnightBech32m.parse(ownAddress).decode(UnshieldedAddress, NETWORK_ID).hexString;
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
const plan = planSpend(rebuilt.coins, color, amount);
const recipientText = recipientArg?.trim() ?? ownAddress;

console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log('');
console.log(`Network:   ${NETWORK}`);
console.log(`Contract:  wnight ${feed.contractAddress} (pinned; feed read ${ageMinutes.toFixed(0)} min ago)`);
console.log(`wNIGHT:    ${formatNight(have?.total ?? 0n)} in ${have?.count ?? 0} coin(s) found in the zswap feed`);
console.log(`Burn:      ${formatNight(amount)} wNIGHT; spends ${plan.inputs.length} coin(s) (${plan.inputs.map((c) => formatNight(c.value)).join(' + ')}), change ${formatNight(plan.change)} wNIGHT back to this wallet`);
console.log(`Pay:       ${amount} STAR (${formatNight(amount)} NIGHT) from the contract to ${recipientText}${recipientText === ownAddress ? '  (this wallet)' : nameNote(recipientName)}`);
console.log(`Expires:   ${localStamp(ttl)}  (the zswap feed's root is valid until ${localStamp(feedDeadline(zfeed))})`);
console.log(`Proving:   here, in WebAssembly: about 10 minutes on a fast laptop, 11 1/2 to 13 on an old one`);
console.log("Fee:       paid by the hot machine's sponsor wallet");
if (ageMinutes > 30) console.warn('WARNING:   the contract feed is over 30 minutes old. Any deposit or redeem since then makes this call fail (nothing is lost; make a new feed).');
console.log('');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount and the recipient above. Type SEND to build and prove: ');
rl.close();
if (answer.trim() !== 'SEND') {
  clearKeys();
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

let bytes: Uint8Array;
try {
  // The call: a fresh coin with a random nonce, created for the contract and burned by it.
  const coin = { nonce: new Uint8Array(randomBytes(32)), color: R.encodeRawTokenType(color), value: amount };
  const built = await buildContractCall(ledgerV9 as never, R, contract, states as never, {
    circuitId: 'redeem',
    args: [coin, { bytes: R.encodeUserAddress(recipientHex ?? ownHex) }],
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
  const bound = (await proveCall(unproven, files, states.address)).bind();
  console.log(`Proved in ${elapsed(Date.now() - p0)}.`);
  checkFinal(bound, NETWORK);
  bytes = bound.serialize();
} catch (err) {
  console.error(`Failed: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`);
  process.exit(1);
} finally {
  clearKeys();
}
if (Date.now() >= ttl.getTime()) {
  console.error(`Proving finished after the expiry (${localStamp(ttl)}). Nothing was written; make new feeds and try again.`);
  process.exit(1);
}
writeFileSync(outPath, toHex(bytes), { mode: 0o600 });
console.log(`Wrote ${outPath} (${bytes.length} bytes, sha256 ${sha256hex(bytes)}): zswap proofs verify and the shielded part balances; the contract's proof is checked by the node.`);
console.log(`Take it to the hot machine and run sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
