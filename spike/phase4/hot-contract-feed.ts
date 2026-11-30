// Phase 4 spike, question 4 (hot machine, online, no secret): the contract state feed a cold wrap or redeem builds from.
// Reads wnight's public states at one block (contract state, zswap chain state, ledger parameters), exactly what
// Midnight.js's createUnprovenCallTxFromInitialStates takes, and writes them as hex to cold-contract.feed.json.
//
//   node_modules/.bin/tsx spike/phase4/hot-contract-feed.ts [contract address] [out]
//
// The address defaults to packages/wnight-cli/.deployment.json. Endpoints as for the other hot scripts (BLOCKFROST_PROJECT_ID,
// or INDEXER_HTTP_URL / INDEXER_WS_URL); the URLs are never printed. A prototype: the feed is not yet checked against the
// chain on the cold side (phase 5 would, as zswapfeed.ts does for the zswap feed).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NETWORK, hotEndpoints } from 'cold-crossing/config.js';
import { toHex } from 'cold-crossing/hex.js';
import { redact } from 'cold-crossing/redact.js';

const ROOT = join(import.meta.dirname, '..', '..');
const deployment = (): { contractAddress: string; wnightColor: string } =>
  JSON.parse(readFileSync(join(ROOT, 'packages', 'wnight-cli', '.deployment.json'), 'utf8'));
const contractAddress = process.argv[2] ?? deployment().contractAddress;
const out = process.argv[3] ?? 'cold-contract.feed.json';
if (!/^[0-9a-f]{64}$/.test(contractAddress)) throw new Error('The contract address must be 64 hex characters.');

const e = hotEndpoints();
const provider = indexerPublicDataProvider(e.indexerHttpUrl, e.indexerWsUrl);
try {
  const read = await provider.queryZSwapAndContractState(contractAddress);
  if (!read) throw new Error(`No contract at ${contractAddress} on ${NETWORK}.`);
  for (const s of [read.contractState, read.zswapChainState, read.ledgerParameters]) {
    if (s.era !== 'v9') throw new Error(`The indexer returned a ${s.era} state; a cold call needs ledger 9.`);
  }
  const feed = {
    kind: 'wnight-contract-feed',
    version: 0,
    network: NETWORK,
    contractAddress,
    protocolVersion: read.protocolVersion,
    readAt: new Date().toISOString(),
    contractState: toHex(read.contractState.serialize()),
    zswapChainState: toHex(read.zswapChainState.serialize()),
    ledgerParameters: toHex(read.ledgerParameters.serialize()),
  };
  writeFileSync(out, JSON.stringify(feed, null, 2) + '\n');
  console.log(`Network:   ${NETWORK}`);
  console.log(`Contract:  ${contractAddress}`);
  console.log(`Protocol:  ${read.protocolVersion}`);
  console.log(`Sizes:     contract state ${feed.contractState.length / 2} B, zswap chain state ${feed.zswapChainState.length / 2} B, parameters ${feed.ledgerParameters.length / 2} B`);
  console.log(`Wrote ${out}. Build the call from it soon: any deposit or redeem by anyone makes it stale, and the call is then rejected whole.`);
} catch (err) {
  console.error(redact(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
process.exit(0);
