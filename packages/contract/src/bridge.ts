// Exports the compiled bridge contract for Midnight.js. Generated code lives in src/managed/bridge (run
// `npm run compile:bridge`; gitignored).
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
import path from 'node:path';

export { Contract, ledger, pureCircuits, type Ledger } from './managed/bridge/contract/index.js';
import { Contract } from './managed/bridge/contract/index.js';

const currentDir = path.resolve(new URL(import.meta.url).pathname, '..');
export const bridgeZkConfigPath = path.resolve(currentDir, 'managed', 'bridge');

/**
 * For deploying only. The constructor never calls the operator's witness, and the online machine never holds the
 * operator's secret: mint and markPaid are built and proved on the cold machine. So the witness here refuses to run.
 */
const noOperatorHere = {
  operatorSecret: (): never => {
    throw new Error("The operator's secret is not on this machine: mint and markPaid are built on the cold machine.");
  },
};

export const CompiledBridgeForDeploy = CompiledContract.make('Bridge', Contract).pipe(
  CompiledContract.withWitnesses(noOperatorHere as never),
  CompiledContract.withCompiledFileAssets(bridgeZkConfigPath),
);
