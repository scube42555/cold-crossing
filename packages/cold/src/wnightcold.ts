// What cold-deposit and cold-redeem share: loading the key files by hash, loading the compiled contract only after its
// hash is checked, reading the contract feed against the pins, and proving a wnight call in-process.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ledgerV9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import * as R from '@midnight-ntwrk/compact-runtime';
import * as zkirV2 from '@midnightntwrk/zkir-v2';
import * as zkirV3 from '@midnightntwrk/zkir-v3';
import { type KeyPins, acceptKeyFiles, diskName, missingKeyFiles } from './coldshielded.js';
import type { CompiledContract } from './coldcontract.js';
import { type CheckedFeed, type Pins, acceptWnightFiles, checkFinalWith, contractStatesFrom, wnightKeyMaterial, wnightProvingProvider } from './wnightfiles.js';
import { WNIGHT_PINS } from './wnightpins.js';

export const sha256hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** Regular files under `dir`, one level of subfolders deep (so the compiler's own managed/wnight layout works too). */
const filesUnder = (dir: string, depth = 1): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    const s = statSync(p);
    if (s.isDirectory()) return depth > 0 ? filesUnder(p, depth - 1) : [];
    return s.isFile() && f !== 'SHA256SUMS' && s.size <= 64 * 2 ** 20 ? [p] : [];
  });

export type ColdFiles = { zswap: Map<string, Uint8Array>; wnight: Map<string, Uint8Array>; contractPath: string };

/** The zswap key files (SDK pins) and the contract's files (`pins`: wnight's by default), each accepted by hash only. */
export const loadKeyFiles = async (keysDir: string, wnightDir: string, pins: Pins = WNIGHT_PINS): Promise<ColdFiles> => {
  const pinsUrl = new URL('effect/KeyMaterial.js', import.meta.resolve('@midnightntwrk/wallet-sdk-prover-client'));
  const { V9KeyMaterial } = (await import(pinsUrl.href)) as { V9KeyMaterial: KeyPins };
  const zEntries = filesUnder(keysDir, 0).map((p) => [p, new Uint8Array(readFileSync(p))] as [string, Uint8Array]);
  const z = acceptKeyFiles(zEntries, V9KeyMaterial, sha256hex);
  const zMissing = missingKeyFiles(zkirV2, z.files);
  if (zMissing.length) throw new Error(`${keysDir} is missing: ${zMissing.map(diskName).join(', ')}. Run fetch-prover-keys on the online machine and copy the folder.`);
  const wPaths = filesUnder(wnightDir);
  const wEntries = wPaths.map((p) => [p, new Uint8Array(readFileSync(p))] as [string, Uint8Array]);
  const w = acceptWnightFiles(wEntries, sha256hex, pins);
  if (w.missing.length) throw new Error(`${wnightDir} is missing (or has a changed copy of): ${w.missing.join(', ')}. Copy the ${pins.name ?? 'wnight'} folder from the bundle build.`);
  const contractBytes = w.files.get('contract.js')!;
  const contractPath = wEntries.find(([, b]) => b === contractBytes)![0];
  return { zswap: z.files, wnight: w.files, contractPath };
};

/** Import the compiled contract, from the file whose hash was just accepted, and check it again right before. */
export const loadContract = async (files: ColdFiles): Promise<{ contract: CompiledContract; wnightDomain: () => Uint8Array }> => {
  if (sha256hex(new Uint8Array(readFileSync(files.contractPath))) !== sha256hex(files.wnight.get('contract.js')!)) {
    throw new Error(`${files.contractPath} changed after it was checked.`);
  }
  const mod = (await import(pathToFileURL(files.contractPath).href)) as { Contract: new (w: object) => CompiledContract; pureCircuits: { wnightDomain: () => Uint8Array } };
  return { contract: new mod.Contract({}), wnightDomain: mod.pureCircuits.wnightDomain };
};

/** Read the contract feed and refuse it unless it is for the pinned contract with the pinned verifier keys. */
export const readContractFeed = (path: string, network: string, now: Date, pins: Pins = WNIGHT_PINS): CheckedFeed =>
  contractStatesFrom(ledgerV9, readFileSync(path, 'utf8'), network, now, sha256hex, pins);

/** Import a compiled contract module from the file whose hash was accepted, checking it again right before. */
export const importCheckedContract = async <M>(files: ColdFiles): Promise<M> => {
  if (sha256hex(new Uint8Array(readFileSync(files.contractPath))) !== sha256hex(files.wnight.get('contract.js')!)) {
    throw new Error(`${files.contractPath} changed after it was checked.`);
  }
  return (await import(pathToFileURL(files.contractPath).href)) as M;
};

/** The wnight color: tokenType(wnightDomain(), contract address), as the contract computes it. */
export const wnightColor = (wnightDomain: () => Uint8Array, address: string): string => R.rawTokenType(wnightDomain(), address);

/** Prove a wnight call (and any zswap parts merged into it) here; returns the proven, unbound transaction. */
export const proveCall = async (unproven: ledgerV9.UnprovenTransaction, files: ColdFiles, address: string, asked: string[] = [], pins: Pins = WNIGHT_PINS) =>
  unproven.prove(
    wnightProvingProvider(wnightKeyMaterial(files.zswap, files.wnight, address, asked, pins), zkirV2 as never, zkirV3 as never),
    ledgerV9.CostModel.initialCostModel(),
  );

/** See checkFinalWith (wnightfiles.ts): well formed, proofs and signatures verify, the shielded part nets to `expected`. */
export const checkFinal = (tx: ledgerV9.FinalizedTransaction, network: string, expected: ReadonlyMap<string, bigint> = new Map()): void =>
  checkFinalWith(ledgerV9, tx, network, expected);

/**
 * Only the compiled contract code from `dir`, accepted by hash against `pins` and imported after a second check: for a
 * cold script that reads the contract's state but proves nothing (the bridge's payout).
 */
export const importPinnedContract = async <M>(dir: string, pins: Pins): Promise<M> => {
  const entries = filesUnder(dir).map((p) => [p, new Uint8Array(readFileSync(p))] as [string, Uint8Array]);
  const w = acceptWnightFiles(entries, sha256hex, pins);
  const bytes = w.files.get('contract.js');
  if (!bytes) throw new Error(`${dir} has no copy of the pinned ${pins.name ?? 'wnight'} contract code (contract.js).`);
  const contractPath = entries.find(([, b]) => b === bytes)![0];
  return importCheckedContract<M>({ zswap: new Map(), wnight: w.files, contractPath });
};
