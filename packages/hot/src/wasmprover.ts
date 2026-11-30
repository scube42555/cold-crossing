// Prove the wallet's own transactions in-process with the wallet SDK's WebAssembly prover instead of the proof server
// (MERGE-PLAN.md 4.4, from the wnight project's MIDNIGHT_PROVER=wasm). Hot machine: the key files come from the SDK's key
// host and are checked against the SHA-256s the SDK pins for ledger 9 before use. The cold side does not use this: it keeps
// its own zkir proving with local, pinned key files (packages/cold/src/coldshielded.ts).
//
// Pass `wasmProverConfig()` as `extraConfig` to buildWallet (wallet.ts). `provers` takes precedence over the configuration's
// `provingServerUrl`. Contract-call proofs made through Midnight.js are a separate provider and still use the proof server.
import { WasmProver } from '@midnightntwrk/wallet-sdk-prover-client/effect';
import type { Log } from './walletstate.js';

export type ProofEvent = { atMs: number; what: string };

const events: ProofEvent[] = [];
let t0 = performance.now();

/** What the WASM prover asked for since the last reset, with times relative to it: one key lookup starts each check or proof. */
export const wasmProofEvents = (): readonly ProofEvent[] => events;

export const resetWasmProofEvents = (): void => {
  events.length = 0;
  t0 = performance.now();
};

/** The wallet configuration that switches its proofs to the WASM prover, recording each key and parameter lookup. */
export const wasmProverConfig = (out?: Pick<Log, 'info'> & { debug?: (m: string) => void }): Record<string, unknown> => {
  const keys = WasmProver.makeV9KeyMaterialProvider();
  const record = (what: string) => {
    events.push({ atMs: performance.now() - t0, what });
    out?.debug?.(`wasm prover: ${what}`);
  };
  out?.info('Proving wallet transactions in-process with the WebAssembly prover, not the proof server.');
  return {
    provers: {
      v9: {
        kind: 'wasm',
        keyMaterialProvider: {
          lookupKey: async (location: string) => {
            record(`key ${location}`);
            return keys.lookupKey(location);
          },
          getParams: async (k: number) => {
            record(`params k=${k}`);
            return keys.getParams(k);
          },
        },
      },
    },
  };
};
