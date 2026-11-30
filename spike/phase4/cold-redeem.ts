// Phase 4 spike, question 4 (cold side, offline): redeem wNIGHT for NIGHT from a wallet whose keys never go online.
//
//   COLD_MNEMONIC=... unshare -rn node_modules/.bin/tsx spike/phase4/cold-redeem.ts <amount> [recipient mn_addr...] \
//       [cold-contract.feed.json] [cold-zswap.feed.json] [tx.hex]
//
// <amount> is in wNIGHT's smallest unit (1 wNIGHT = 1,000,000), the NIGHT paid out in STAR. The recipient defaults to this
// wallet's own unshielded address.
// 1. Rebuild this wallet's coins from the zswap feed (as cold-shielded-transfer does) and choose the wNIGHT coin(s).
// 2. Build wnight's redeem(coin, recipient) from the contract feed with Midnight.js: `coin` is a NEW coin with a random nonce
//    that the transaction creates for the contract and burns; the contract pays `amount` NIGHT to the recipient.
// 3. Add this wallet's own part: the spend of the chosen coin(s) and the change back to itself, in the same guaranteed
//    section, so the shielded part balances.
// 4. Prove all of it here (contract redeem, burn output, transient, spends, change), bind, check, and write tx.hex.
//    Nothing unshielded is spent by this wallet, so nothing is signed: the NIGHT comes from the contract.
//
// SPIKE_FAKE_COIN=<value> is for an offline dry run with a throwaway wallet: it inserts a wNIGHT coin locally (the chain
// never saw it) and dates the transaction from the feed's tip, so an old feed can be used. Never with a real wallet.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import * as L from '@midnightntwrk/ledger-v9';
import { MidnightBech32m, UnshieldedAddress } from '@midnightntwrk/wallet-sdk';
import { createUnprovenCallTxFromInitialStates } from '@midnight-ntwrk/midnight-js-contracts';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { SerializedContractState, SerializedLedgerParameters, SerializedZswapChainState } from '@midnight-ntwrk/midnight-js-types';
import { encodeUserAddress } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import { NETWORK, NETWORK_ID } from 'cold-crossing/config.js';
import { fromHex, toHex } from 'cold-crossing/hex.js';
import { deriveAndWipe, readSeed } from 'cold-crossing/keys.js';
import { balancesOf, planSpend, rebuildFromFeed, spendTtl } from 'cold-crossing/coldshielded.js';
import { inspectFeed } from 'cold-crossing/zswapfeed.js';
import { formatNight } from 'cold-crossing/txinfo.js';
import { elapsed, localStamp } from 'cold-crossing/timefmt.js';
import { CompiledWnight, pureCircuits, zkConfigPath } from '../../packages/contract/src/index.js';
import { freshCoin, tokenColor } from '../../packages/contract/src/test/coins.js';
import { makeProver } from './prover.js';

const startedAt = Date.now();
const [amountText, recipientArg, contractFeedPath = 'cold-contract.feed.json', zswapFeedPath = 'cold-zswap.feed.json', outPath = 'tx.hex'] =
  process.argv.slice(2);
if (!amountText || !/^[1-9][0-9]*$/.test(amountText)) throw new Error('Usage: cold-redeem.ts <amount, digits only> [recipient] [contract feed] [zswap feed] [out]');
const amount = BigInt(amountText);
const fake = process.env.SPIKE_FAKE_COIN ? BigInt(process.env.SPIKE_FAKE_COIN) : undefined;

// Everything public is checked before any key is touched.
const cfeed = JSON.parse(readFileSync(contractFeedPath, 'utf8')) as {
  kind: string; network: string; contractAddress: string; readAt: string; contractState: string; zswapChainState: string; ledgerParameters: string;
};
if (cfeed.kind !== 'wnight-contract-feed') throw new Error(`${contractFeedPath} is not a wnight contract feed.`);
if (cfeed.network !== NETWORK) throw new Error(`The contract feed is for ${cfeed.network}, not ${NETWORK}.`);
const zfeed = inspectFeed(readFileSync(zswapFeedPath, 'utf8'));
const now = fake !== undefined ? new Date(zfeed.tip.timestamp + 5 * 60_000) : new Date();
const ttl = spendTtl(zfeed, now); // inside the zswap root's lifetime, with a margin for the sponsor
const color = tokenColor(pureCircuits.wnightDomain(), cfeed.contractAddress).hex;

const keys = deriveAndWipe(readSeed('COLD'));
const zswapKeys = L.ZswapSecretKeys.fromSeed(keys.seeds.shielded);
const ownAddress = keys.unshieldedKeystore.getBech32Address().asString();
const recipientText = recipientArg ?? ownAddress;
const recipientHex = MidnightBech32m.parse(recipientText).decode(UnshieldedAddress, NETWORK_ID).hexString;

let rebuilt = rebuildFromFeed(L as never, zswapKeys as never, zfeed);
if (fake !== undefined) {
  const state = rebuilt.state.insertCoin(zswapKeys as never, L.createShieldedCoinInfo(color, fake) as never);
  rebuilt = { state, coins: [...state.coins] };
}
const have = balancesOf(rebuilt.coins).get(color);
const plan = planSpend(rebuilt.coins, color, amount);

console.log(`Started:   ${localStamp(new Date(startedAt))}`);
console.log(`Network:   ${NETWORK}`);
console.log(`Contract:  ${cfeed.contractAddress} (contract feed read ${((Date.now() - Date.parse(cfeed.readAt)) / 60_000).toFixed(0)} min ago)`);
console.log(`wNIGHT:    ${formatNight(have?.total ?? 0n)} in ${have?.count ?? 0} coin(s) from the zswap feed${fake !== undefined ? ' (DRY RUN: a locally inserted coin)' : ''}`);
console.log(`Redeem:    ${formatNight(amount)} wNIGHT, burned; spends ${plan.inputs.length} coin(s), change ${formatNight(plan.change)} wNIGHT back to this wallet`);
console.log(`Pays:      ${amount} STAR (${formatNight(amount)} NIGHT) from the contract to ${recipientText}${recipientText === ownAddress ? ' (this wallet)' : ''}`);
console.log(`Expires:   ${localStamp(ttl)}; the DUST fee is paid by the sponsor`);
console.log(`Proving:   here, about 9 minutes on a fast laptop, about 15 on the Tails laptop`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check the amount and the recipient. Type SEND to build and prove: ');
rl.close();
if (answer.trim() !== 'SEND') {
  console.log('Cancelled. Nothing was built.');
  process.exit(1);
}

// 2. The call: a fresh coin for the contract, burned by it, and the NIGHT payout.
const ttlSeconds = Math.floor((ttl.getTime() - now.getTime()) / 1000);
const call = await createUnprovenCallTxFromInitialStates(
  new NodeZkConfigProvider<'deposit' | 'redeem'>(zkConfigPath),
  {
    compiledContract: CompiledWnight,
    circuitId: 'redeem',
    contractAddress: cfeed.contractAddress,
    args: [freshCoin(color, amount), { bytes: encodeUserAddress(recipientHex) }],
    coinPublicKey: zswapKeys.coinPublicKey,
    initialContractState: SerializedContractState.fromBytes('v9', fromHex(cfeed.contractState)),
    initialZswapChainState: SerializedZswapChainState.fromBytes('v9', fromHex(cfeed.zswapChainState)),
    ledgerParameters: SerializedLedgerParameters.fromBytes('v9', fromHex(cfeed.ledgerParameters)),
    config: { networkId: NETWORK, ttlSeconds },
  } as never,
  zswapKeys.encryptionPublicKey,
);
const callTx = (call as { private: { unprovenTx: { deserialize(m: object): L.UnprovenTransaction } } }).private.unprovenTx.deserialize({ v9: L.Transaction });

// 3. This wallet's part: spend the chosen coin(s), change back to itself.
let state = rebuilt.state as unknown as L.ZswapLocalState;
let offer: L.ZswapOffer<L.PreProof> | undefined;
const add = (o: L.ZswapOffer<L.PreProof>) => (offer = offer ? offer.merge(o) : o);
for (const coin of plan.inputs) {
  const [next, input] = state.spend(zswapKeys, coin as never, 0, ttl);
  state = next;
  add(L.ZswapOffer.fromInput(input));
}
if (plan.change > 0n) {
  add(L.ZswapOffer.fromOutput(L.ZswapOutput.new(L.createShieldedCoinInfo(color, plan.change), 0, zswapKeys.coinPublicKey, zswapKeys.encryptionPublicKey)));
}
const unproven = callTx.merge(L.Transaction.fromParts(NETWORK, offer));
const g = unproven.guaranteedOffer;
console.log(`Built:     ${g?.inputs.length ?? 0} spend(s), ${g?.outputs.length ?? 0} output(s), ${g?.transients.length ?? 0} transient(s) and the redeem call; wNIGHT delta ${g?.deltas.get(color) ?? 0n}`);

// 4. Prove, bind, check.
const { provider, asked } = makeProver();
const p0 = performance.now();
console.log(`Proving (started ${localStamp(new Date())}); the machine is busy until it finishes...`);
const bound = (await unproven.prove(provider, L.CostModel.initialCostModel())).bind();
console.log(`Proved in ${elapsed(performance.now() - p0)} (${asked.filter((a) => a.startsWith('key')).length} key lookups); peak memory ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB.`);
const strictness = new L.WellFormedStrictness();
strictness.enforceBalancing = false;
strictness.verifySignatures = true;
strictness.enforceLimits = true;
strictness.verifyNativeProofs = true;
strictness.verifyContractProofs = false; // needs the contract on the ledger; the node checks it
// The call's intent is dated by Midnight.js from the real clock, so check against it (also in a dry run).
bound.wellFormed(L.LedgerState.blank(NETWORK), strictness, new Date());
for (const [type, delta] of bound.guaranteedOffer?.deltas ?? new Map()) {
  if (delta !== 0n) throw new Error(`The shielded part does not balance for ${type} (${delta}). Nothing was written.`);
}
const hex = toHex(bound.serialize());
writeFileSync(outPath, hex, { mode: 0o600 });
console.log(`Wrote ${outPath} (${hex.length / 2} bytes): signatures and zswap proofs verify, the shielded part balances.`);
console.log(`Take it to the hot machine and run sponsor-submit before ${localStamp(ttl)}.`);
console.log(`Finished:  ${localStamp(new Date())}  (total ${elapsed(Date.now() - startedAt)})`);
process.exit(0);
