// Phase 4 spike: one in-process proving provider for a wnight call. The contract's circuits are zkir v3 (compactc 0.36.1),
// zswap's are zkir v2, so each proof goes to the runtime its circuit's header names, as the wallet SDK's WasmProver does.
// Key files come from packages/contract (the contract's) and prover-keys/ (zswap's and the parameters for k=14 and 15).
// A prototype: files are read by name here; a cold script would accept them by SHA-256 only, like coldshielded.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as L from '@midnightntwrk/ledger-v9';
import * as Z2 from '@midnightntwrk/zkir-v2';
import * as Z3 from '@midnightntwrk/zkir-v3';
import { zkConfigPath } from '../../packages/contract/src/index.js';

const ROOT = join(import.meta.dirname, '..', '..');
const keys = join(zkConfigPath, 'keys');
const zkir = join(zkConfigPath, 'zkir');
const pk = join(ROOT, 'prover-keys');

export const files: Record<string, { prover: string; verifier: string; ir: string }> = {
  deposit: { prover: join(keys, 'deposit.prover'), verifier: join(keys, 'deposit.verifier'), ir: join(zkir, 'deposit.bzkir') },
  redeem: { prover: join(keys, 'redeem.prover'), verifier: join(keys, 'redeem.verifier'), ir: join(zkir, 'redeem.bzkir') },
  'midnight/zswap/spend': { prover: join(pk, 'spend.prover'), verifier: join(pk, 'spend.verifier'), ir: join(pk, 'spend.bzkir') },
  'midnight/zswap/output': { prover: join(pk, 'output.prover'), verifier: join(pk, 'output.verifier'), ir: join(pk, 'output.bzkir') },
};

/** Contract circuits are asked for as 'contract:<address>/<circuit>?vk=<hash>'; zswap's as 'midnight/zswap/<circuit>'. */
const circuitFor = (location: string) => files[location] ?? files[/^contract:[0-9a-f]+\/([A-Za-z0-9_]+)\?/.exec(location)?.[1] ?? ''];

const V3 = new TextEncoder().encode('midnight:ir-source[v3-generic]:');
const isV3 = (ir: Uint8Array) => ir.length >= V3.length && V3.every((b, i) => ir[i] === b);

/** The provider, and the list of what it was asked for (key locations and parameter sizes), in order. */
export const makeProver = (): { provider: L.ProvingProvider; asked: string[] } => {
  const asked: string[] = [];
  const km = {
    lookupKey: async (location: string) => {
      asked.push(`key ${location.replace(/^(contract:[0-9a-f]{8})[0-9a-f]+(\/\w+)\?vk=.*$/, '$1…$2')}`);
      const f = circuitFor(location);
      if (!f) return undefined;
      return { proverKey: readFileSync(f.prover), verifierKey: readFileSync(f.verifier), ir: readFileSync(f.ir) };
    },
    getParams: async (k: number) => {
      asked.push(`params k=${k}`);
      return readFileSync(join(pk, `bls_midnight_2p${k}`));
    },
  };
  const v2 = Z2.provingProvider(km);
  const v3 = Z3.provingProvider(km);
  const pick = async (location: string) => {
    const m = await km.lookupKey(location);
    return m && isV3(m.ir) ? v3 : v2;
  };
  const provider = {
    lookupKey: km.lookupKey,
    check: async (preimage: Uint8Array, location: string) => (await pick(location)).check(preimage, location),
    prove: async (preimage: Uint8Array, location: string, overwrite?: bigint) => (await pick(location)).prove(preimage, location, overwrite),
  } as unknown as L.ProvingProvider;
  return { provider, asked };
};
