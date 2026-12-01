// The wnight contract feed: the contract's public states at one block, which the hot machine reads from the indexer
// (hot-contract-feed) and the cold machine builds a deposit or redeem from. Plain JSON and hex, no SDK imports, so the
// cold page can reuse it. Untrusted input on the cold side: everything is validated here, and the contents are checked
// against the bundle's pins (packages/cold/src/wnightfiles.ts).
//
// A feed that lies cannot move funds. The address and the verifier keys are pinned on the cold side. The state values
// the call reads are rechecked by the ledger at inclusion, so a false or stale value only gets the whole transaction
// rejected (the call is guaranteed-only; MERGE-PLAN.md phase 4).

export const CONTRACT_FEED_KIND = 'wnight-contract-feed';
export const CONTRACT_FEED_VERSION = 1;
export const MAX_CONTRACT_FEED_BYTES = 1024 * 1024;

export type ContractFeed = {
  kind: typeof CONTRACT_FEED_KIND;
  version: typeof CONTRACT_FEED_VERSION;
  network: string;
  contractAddress: string;
  /** The protocol version of the block the states were read at. */
  protocolVersion: number;
  /** When the hot machine read them (ISO 8601). */
  readAt: string;
  /** Ledger-serialized, hex. */
  contractState: string;
  zswapChainState: string;
  ledgerParameters: string;
};

const HEX = /^(?:[0-9a-f]{2})+$/;

export const inspectContractFeed = (text: string): ContractFeed => {
  if (text.length > MAX_CONTRACT_FEED_BYTES) throw new Error(`The contract feed is larger than ${MAX_CONTRACT_FEED_BYTES} bytes.`);
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('The contract feed is not valid JSON.');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('The contract feed is not a JSON object.');
  if (v.kind !== CONTRACT_FEED_KIND) throw new Error('This is not a wnight contract feed (kind).');
  if (v.version !== CONTRACT_FEED_VERSION) throw new Error(`Contract feed version ${String(v.version)}; this version reads ${CONTRACT_FEED_VERSION}. Make a new feed with the same release.`);
  if (typeof v.network !== 'string' || !/^[a-z]+$/.test(v.network)) throw new Error('The contract feed has no valid network.');
  if (typeof v.contractAddress !== 'string' || !/^[0-9a-f]{64}$/.test(v.contractAddress)) throw new Error('The contract feed has no valid contract address.');
  if (typeof v.protocolVersion !== 'number' || !Number.isInteger(v.protocolVersion) || v.protocolVersion < 2_000_000) {
    throw new Error('The contract feed was not read on ledger 9 (protocol version below 2000000).');
  }
  if (typeof v.readAt !== 'string' || Number.isNaN(Date.parse(v.readAt))) throw new Error('The contract feed has no valid read time.');
  for (const k of ['contractState', 'zswapChainState', 'ledgerParameters'] as const) {
    if (typeof v[k] !== 'string' || !HEX.test(v[k] as string)) throw new Error(`The contract feed's ${k} is not hex.`);
  }
  return v as unknown as ContractFeed;
};

/** Minutes since the hot machine read the states, by this machine's clock. */
export const contractFeedAgeMinutes = (feed: ContractFeed, now: Date): number => (now.getTime() - Date.parse(feed.readAt)) / 60_000;
