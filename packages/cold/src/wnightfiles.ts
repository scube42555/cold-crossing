// The wnight files on the cold machine, accepted by hash only, and the checks that tie a contract feed to them. Also
// the proving provider for a wnight call: the contract's circuits are zkir v3 (compactc 0.36.1) and zswap's are zkir v2,
// so each proof goes to the runtime its circuit's header names, as the wallet SDK's WasmProver does.
//
// The ledger, the two zkir runtimes and the hash function are passed in; nothing here imports WebAssembly at run time.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import type * as ZkirV2 from '@midnightntwrk/zkir-v2';
import { CIRCUITS as ZSWAP_CIRCUITS } from './coldshielded.js';
import { type ContractStates, keyLocationFor } from './coldcontract.js';
import { type ContractFeed, contractFeedAgeMinutes, inspectContractFeed } from './contractfeed.js';
import { fromHex } from './hex.js';
import { WNIGHT_PINS } from './wnightpins.js';

/**
 * A contract's pins: its files by SHA-256 and its deployed address per network. `circuits` and `name` default to wnight's
 * (deposit, redeem); the bridge's pins (bridgepins.ts) name their own, so the same checks serve both.
 */
export type Pins = {
  files: Readonly<Record<string, string>>;
  contracts: Readonly<Record<string, string>>;
  circuits?: readonly string[];
  name?: string;
};
export const CONTRACT_CIRCUITS = ['deposit', 'redeem'] as const;
const circuitsOf = (pins: Pins): readonly string[] => pins.circuits ?? CONTRACT_CIRCUITS;
const nameOf = (pins: Pins): string => pins.name ?? 'wnight';
export type ContractCircuit = (typeof CONTRACT_CIRCUITS)[number];

/**
 * Accept the wnight files in a folder by hash: (file name, bytes) pairs; whatever matches no pin is reported and left
 * out. Returns the accepted files under their pinned names, and which pinned files are missing.
 */
export const acceptWnightFiles = (
  entries: readonly [string, Uint8Array][],
  sha256hex: (b: Uint8Array) => string,
  pins: Pins = WNIGHT_PINS,
): { files: Map<string, Uint8Array>; rejected: string[]; missing: string[] } => {
  const byHash = new Map(Object.entries(pins.files).map(([name, digest]) => [digest, name]));
  const files = new Map<string, Uint8Array>();
  const rejected: string[] = [];
  for (const [name, bytes] of entries) {
    const pinned = byHash.get(sha256hex(bytes));
    if (pinned) files.set(pinned, bytes);
    else rejected.push(name);
  }
  return { files, rejected, missing: Object.keys(pins.files).filter((n) => !files.has(n)) };
};

/** Refuse a feed for another network or contract, or whose verifier keys are not the bundle's. */
export const checkFeedAgainstPins = (
  L: typeof LedgerV9,
  feed: ContractFeed,
  network: string,
  sha256hex: (b: Uint8Array) => string,
  pins: Pins = WNIGHT_PINS,
): LedgerV9.ContractState => {
  if (feed.network !== network) throw new Error(`The contract feed is for ${feed.network}, not ${network}.`);
  const pinned = pins.contracts[network];
  if (!pinned) throw new Error(`This bundle pins no ${nameOf(pins)} contract on ${network}.`);
  if (feed.contractAddress !== pinned) {
    throw new Error(`The contract feed is for contract ${feed.contractAddress}, not the pinned ${nameOf(pins)} contract ${pinned}. Refusing.`);
  }
  const state = L.ContractState.deserialize(fromHex(feed.contractState));
  for (const c of circuitsOf(pins)) {
    const vk = state.operation(c)?.verifierKey;
    if (!vk || sha256hex(vk) !== pins.files[`${c}.verifier`]) {
      throw new Error(`The contract feed's ${c} verifier key is not the pinned one: not the contract this bundle was built for.`);
    }
  }
  return state;
};

export type CheckedFeed = { feed: ContractFeed; states: ContractStates; ageMinutes: number };

/** Read a contract feed's text and refuse it unless it is for the pinned contract with the pinned verifier keys. */
export const contractStatesFrom = (
  L: typeof LedgerV9,
  text: string,
  network: string,
  now: Date,
  sha256hex: (b: Uint8Array) => string,
  pins: Pins = WNIGHT_PINS,
): CheckedFeed => {
  const feed = inspectContractFeed(text);
  const contractState = checkFeedAgainstPins(L, feed, network, sha256hex, pins);
  return {
    feed,
    ageMinutes: contractFeedAgeMinutes(feed, now),
    states: {
      address: feed.contractAddress,
      contractState,
      zswapChainState: L.ZswapChainState.deserialize(fromHex(feed.zswapChainState)),
      ledgerParameters: L.LedgerParameters.deserialize(fromHex(feed.ledgerParameters)),
    },
  };
};

/**
 * The cold side's last check on a finalized transaction: well formed, signatures and zswap proofs verify, and the
 * shielded part nets to exactly `expected` per token (nothing for a redeem; minus the minted amount for a deposit,
 * whose new coin is balanced by the contract's mint, not by an input). The contract proof is left to the node, which
 * holds the contract (verifying it needs the contract on the ledger).
 */
export const checkFinalWith = (
  L: typeof LedgerV9,
  tx: LedgerV9.FinalizedTransaction,
  network: string,
  expected: ReadonlyMap<string, bigint> = new Map(),
): void => {
  const s = new L.WellFormedStrictness();
  s.enforceBalancing = false;
  s.verifySignatures = true;
  s.enforceLimits = true;
  s.verifyNativeProofs = true;
  s.verifyContractProofs = false;
  tx.wellFormed(L.LedgerState.blank(network), s, new Date());
  const deltas = tx.guaranteedOffer?.deltas ?? new Map<string, bigint>();
  for (const type of new Set([...deltas.keys(), ...expected.keys()])) {
    const got = deltas.get(type) ?? 0n;
    const want = expected.get(type) ?? 0n;
    if (got !== want) throw new Error(`The shielded part nets to ${got} of token ${type}, not the expected ${want}`);
  }
};

const V3_HEADER = new TextEncoder().encode('midnight:ir-source[v3-generic]:');
const isZkirV3 = (ir: Uint8Array) => ir.length >= V3_HEADER.length && V3_HEADER.every((b, i) => ir[i] === b);

/**
 * Key material for a wnight call: zswap's circuits from the accepted prover-keys files (coldshielded.ts's names), the
 * contract's from the accepted wnight files, and only at the pinned address with the pinned verifier key.
 */
export const wnightKeyMaterial = (
  zswapFiles: ReadonlyMap<string, Uint8Array>,
  wnightFiles: ReadonlyMap<string, Uint8Array>,
  address: string,
  asked: string[] = [],
  pins: Pins = WNIGHT_PINS,
): ZkirV2.KeyMaterialProvider => {
  const need = (m: ReadonlyMap<string, Uint8Array>, n: string) => {
    const b = m.get(n);
    if (!b) throw new Error(`The prover needs ${n}; it is not among the accepted key files.`);
    return b;
  };
  const contractLocations = new Map(circuitsOf(pins).map((c) => [keyLocationFor(address, c, pins.files[`${c}.verifier`]!), c] as const));
  return {
    lookupKey: async (location) => {
      asked.push(location.startsWith('contract:') ? `contract ${contractLocations.get(location) ?? '?'}` : location);
      const z = ZSWAP_CIRCUITS[location];
      if (z) return { proverKey: need(zswapFiles, `${z}.prover`), verifierKey: need(zswapFiles, `${z}.verifier`), ir: need(zswapFiles, `${z}.bzkir`) };
      const c = contractLocations.get(location);
      if (c) return { proverKey: need(wnightFiles, `${c}.prover`), verifierKey: need(wnightFiles, `${c}.verifier`), ir: need(wnightFiles, `${c}.bzkir`) };
      return undefined;
    },
    getParams: async (k) => {
      asked.push(`params k=${k}`);
      return need(zswapFiles, `params/${k}`);
    },
  };
};

type Zkir = { provingProvider: (km: ZkirV2.KeyMaterialProvider) => { check: Function; prove: Function } };

/** One proving provider for the ledger: each proof to the zkir runtime its circuit was compiled for. */
export const wnightProvingProvider = (km: ZkirV2.KeyMaterialProvider, Z2: Zkir, Z3: Zkir): LedgerV9.ProvingProvider => {
  const v2 = Z2.provingProvider(km);
  const v3 = Z3.provingProvider(km);
  const pick = async (location: string) => {
    const m = await km.lookupKey(location);
    return m && isZkirV3(m.ir) ? v3 : v2;
  };
  return {
    lookupKey: km.lookupKey,
    check: async (preimage: Uint8Array, location: string) => (await pick(location)).check(preimage, location),
    prove: async (preimage: Uint8Array, location: string, overwrite?: bigint) => (await pick(location)).prove(preimage, location, overwrite),
  } as unknown as LedgerV9.ProvingProvider;
};
