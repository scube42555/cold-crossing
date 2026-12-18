// Run on the HOT machine. Writes the wnight contract feed that cold-deposit and cold-redeem build from: the contract's
// state, its zswap chain state and the ledger parameters, all read at ONE block from the indexer. Public data only; no
// key is involved.
//
// Usage: node dist/hot-contract-feed.js [contract address] [out]
//   The address defaults to the wnight contract pinned for this network (packages/core/src/wnightpins.ts).
//   Default out: cold-contract.feed.json
//
// Build the call from it soon: any deposit or redeem by anyone changes the state, and a call built on a stale feed is
// rejected whole on chain (no fee, nothing moved). Endpoints as for the other hot scripts; the URLs are never printed.
import { NETWORK, hotEndpoints } from './config.js';
import { writeFileSync } from 'node:fs';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import { CONTRACT_FEED_KIND, CONTRACT_FEED_VERSION, type ContractFeed, inspectContractFeed } from './contractfeed.js';
import { fromHex } from './hex.js';
import { indexerAsk } from './indexer.js';
import { WNIGHT_PINS } from './wnightpins.js';
import { BRIDGE_PINS } from './bridgepins.js';
import { pinnedBridgeIndex } from './bridgecontracts.js';

const [addressArg, out = 'cold-contract.feed.json'] = process.argv.slice(2);
const address = (addressArg ?? WNIGHT_PINS.contracts[NETWORK] ?? '').toLowerCase();
if (!/^[0-9a-f]{64}$/.test(address)) throw new Error(`No wnight contract is pinned for ${NETWORK}; give the contract address (64 hex).`);
const pinnedName = address === WNIGHT_PINS.contracts[NETWORK] ? 'wnight' : pinnedBridgeIndex(NETWORK, address) !== undefined ? 'bridge' : undefined;
if (addressArg && !pinnedName) {
  console.warn(`WARNING: ${address} is neither the pinned wnight nor the pinned bridge contract; the cold scripts will refuse this feed.`);
}
const { indexerHttpUrl } = hotEndpoints();

type Tip = { block?: { height?: number } | null };
type AtBlock = {
  block?: { height?: number; hash?: string; timestamp?: number; protocolVersion?: number; ledgerParameters?: string; contractZswapState?: string } | null;
  contract?: { state?: string } | null;
};

// One block for all three, so they agree: the tip's height, then everything at that height.
const tip = await indexerAsk<Tip>(indexerHttpUrl, '{ block { height } }');
const height = tip.data?.block?.height;
if (typeof height !== 'number') {
  console.error(`Could not read the chain tip from the indexer (${tip.why ?? 'no block in its answer'}). Nothing was written.`);
  process.exit(1);
}
const atBlock = await indexerAsk<AtBlock>(
  indexerHttpUrl,
  `{ block(offset: { height: ${height} }) { height hash timestamp protocolVersion ledgerParameters contractZswapState(address: "${address}") }
     contract(address: "${address}", offset: { height: ${height} }) { state } }`,
);
const data = atBlock.data;
const b = data?.block;
const state = data?.contract?.state;
if (!b || typeof b.protocolVersion !== 'number' || !b.ledgerParameters || !b.contractZswapState) {
  console.error(`The indexer did not return block ${height}'s parameters and zswap state (${atBlock.why ?? 'parts missing from its answer'}). Nothing was written.`);
  process.exit(1);
}
if (!state) {
  console.error(`No contract ${address} on ${NETWORK} at block ${height}. Nothing was written.`);
  process.exit(1);
}

// Decode each part with the ledger before writing, so a bad answer is caught here rather than on the cold machine.
const cs = ledgerV9.ContractState.deserialize(fromHex(state));
ledgerV9.ZswapChainState.deserialize(fromHex(b.contractZswapState));
ledgerV9.LedgerParameters.deserialize(fromHex(b.ledgerParameters));
const entryPoints = pinnedName === 'bridge' ? [...BRIDGE_PINS.circuits] : ['deposit', 'redeem'];
const missing = entryPoints.filter((c) => !cs.operation(c)?.verifierKey);
if (missing.length) {
  console.error(`The contract at ${address} has no ${missing.join(' or ')} entry point: not ${pinnedName ?? 'wnight'}. Nothing was written.`);
  process.exit(1);
}

const feed: ContractFeed = {
  kind: CONTRACT_FEED_KIND,
  version: CONTRACT_FEED_VERSION,
  network: NETWORK,
  contractAddress: address,
  protocolVersion: b.protocolVersion,
  readAt: new Date().toISOString(),
  contractState: state,
  zswapChainState: b.contractZswapState,
  ledgerParameters: b.ledgerParameters,
};
const text = JSON.stringify(feed, null, 2) + '\n';
inspectContractFeed(text); // the cold side's own checks, before it travels
writeFileSync(out, text);
console.log(`Network:   ${NETWORK}`);
console.log(`Contract:  ${address}${pinnedName ? ` (the pinned ${pinnedName} contract)` : ''}`);
console.log(`Block:     ${b.height} (${b.hash?.slice(0, 16)}...), ${typeof b.timestamp === 'number' ? new Date(b.timestamp).toISOString() : 'time unknown'}, protocol ${b.protocolVersion}`);
console.log(`Wrote ${out} (${text.length} bytes). Copy it to the cold machine and build the call soon: any deposit or redeem since this block makes it fail (harmlessly).`);
process.exit(0);
