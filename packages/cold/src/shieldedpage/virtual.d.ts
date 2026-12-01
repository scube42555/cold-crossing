// Made by scripts/build-cold-shielded-page.mjs: each WebAssembly module inlined in the page and started (top-level
// await) before anything that imports it runs; the module is the package's own API. The pins are inlined at build time.
declare module 'virtual:started-ledger-v9' {
  export * from '@midnightntwrk/ledger-v9';
  export const __memory: () => WebAssembly.Memory;
}
declare module 'virtual:started-zkir-v2' {
  export * from '@midnightntwrk/zkir-v2';
  export const __memory: () => WebAssembly.Memory;
}
declare module 'virtual:started-zkir-v3' {
  export * from '@midnightntwrk/zkir-v3';
  export const __memory: () => WebAssembly.Memory;
}
declare module 'virtual:wnight-contract' {
  export const Contract: new (witnesses: object) => import('../coldcontract.js').CompiledContract;
  export const pureCircuits: { wnightDomain: () => Uint8Array };
}
/** The SDK's SHA-256 pins for the zswap spend and output files and the public parameters (scripts/prover-lab-pins.mjs). */
declare const __ZSWAP_PINS__: import('../coldshielded.js').KeyPins;
declare const __ZSWAP_PINS_SOURCE__: string;
