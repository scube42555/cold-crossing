// The files the cold machine needs for a bridge call (mint, burn, markPaid): the name the pins and the bundle use -> the
// path under packages/contract/src/managed/bridge/ where the compiler writes it. Shared by pin-bridge.mjs and copy-bridge.mjs.
export const BRIDGE_CIRCUITS = ['mint', 'burn', 'markPaid'];
export const BRIDGE_FILES = {
  'contract.js': 'contract/index.js',
  ...Object.fromEntries(
    BRIDGE_CIRCUITS.flatMap((c) => [
      [`${c}.prover`, `keys/${c}.prover`],
      [`${c}.verifier`, `keys/${c}.verifier`],
      [`${c}.bzkir`, `zkir/${c}.bzkir`],
    ]),
  ),
};
