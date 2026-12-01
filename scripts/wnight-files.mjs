// The files the cold machine needs for a wnight call: the name the pins and the bundle use -> the path under
// packages/contract/src/managed/wnight/ where the compiler writes it. Shared by pin-wnight.mjs and copy-wnight.mjs.
export const WNIGHT_FILES = {
  'contract.js': 'contract/index.js',
  'deposit.prover': 'keys/deposit.prover',
  'deposit.verifier': 'keys/deposit.verifier',
  'deposit.bzkir': 'zkir/deposit.bzkir',
  'redeem.prover': 'keys/redeem.prover',
  'redeem.verifier': 'keys/redeem.verifier',
  'redeem.bzkir': 'zkir/redeem.bzkir',
};
