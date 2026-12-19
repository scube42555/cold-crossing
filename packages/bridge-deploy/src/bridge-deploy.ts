// Hot: deploy the bridge contract for one bridge-config.json (BRIDGE-DESIGN.md phase B3, step c), paid by the sponsor.
// Run it from the bridge's own folder (the launcher runs this file in the folder you are in):
//   read -rs SPONSOR_MNEMONIC; export SPONSOR_MNEMONIC
//   node <cold-crossing>/packages/bridge-deploy/bridge-deploy.mjs [bridge-config.json]
// The contract goes to the config's Midnight network (the launcher sets MIDNIGHT_NETWORK from it unless set; mainnet needs ALLOW_MAINNET=1), with
// the constructor arguments from the config (hot:bridge-config): the operator's commitment, the Cardano asset id and the
// sizes. The sponsor pays in DUST, resuming its saved state from this folder's .wallet-state/ (MIDNIGHT_WALLET_STATE_DIR
// to use another). Writes the contract's address and the bridged token's color back into the config, and the contract's
// maintenance key to maintenance-key.json here (mode 600, never overwritten, never printed): whoever holds it can change
// the contract's circuits, so move it off this machine (the owner's choice, 2026-12-18). Then npm run pin:bridge.
import 'cold-crossing/config.js'; // first: its first import is redact.js, so nothing below prints a token
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { WebSocket } from 'ws';
import { deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { ContractState } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';
import type { ContractStateRead } from '@midnight-ntwrk/midnight-js-types';
import { NETWORK, hotEndpoints } from 'cold-crossing/config.js';
import { bridgeNetworksHere } from 'cold-crossing/bridgenet.js';
import { deriveAndWipe, readSeed } from 'cold-crossing/keys.js';
import { buildWallet, loadWalletState, syncAndSave, walletStateRef } from 'cold-crossing/wallet.js';
import { CompiledBridgeForDeploy, bridgeZkConfigPath, ledger, pureCircuits } from '../../contract/src/bridge.js';
import { tokenColor } from '../../contract/src/test/coins.js';
import { DeployWallet, deployProviders, memoryPrivateState } from './provider.js';

// The indexer client needs a global WebSocket under Node.
(globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;

const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

// The bridge folder: where this runs (bridge-deploy.mjs keeps your folder; npm --prefix would not, so it is not used).
const here = process.cwd();
const inHere = (p: string): string => (isAbsolute(p) ? p : resolve(here, p));
const file = inHere(process.argv[2] ?? 'bridge-config.json');
const keyFile = join(here, 'maintenance-key.json');
const stateDir = inHere(process.env['MIDNIGHT_WALLET_STATE_DIR']?.trim() || '.wallet-state');

if (!existsSync(file)) stop(`${file} is not there: run this from the bridge's folder, or give the config's path.`);
const config = JSON.parse(readFileSync(file, 'utf8'));
if (config.kind !== 'bridge-config' || config.version !== 1) stop(`${file} is not a bridge-config file (version 1) from hot:bridge-config.`);
if (config.midnight?.contractAddress) stop(`${file} already names a deployed contract (${config.midnight.contractAddress}). Use a fresh config to deploy again.`);
if (existsSync(keyFile)) stop(`${keyFile} exists: a maintenance key from another deploy. Move it away (it is not overwritten), then run this again.`);
let nets: ReturnType<typeof bridgeNetworksHere>;
try {
  nets = bridgeNetworksHere(config, NETWORK, process.env['ALLOW_MAINNET'] === '1');
} catch (e) {
  stop(`${file}: ${e instanceof Error ? e.message : String(e)}`);
}
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const args = [bytes(config.operator.commitmentHex), bytes(config.cardanoAssetIdHex), ...config.sizes.map((s: string) => BigInt(s))];
if (args[0]!.length !== 32 || args[1]!.length !== 32 || args.length !== 5) stop(`${file}: the commitment, the asset id or the sizes are malformed.`);

const keys = deriveAndWipe(readSeed('SPONSOR'));
console.log(`Network:     ${nets!.label}${nets!.mainnet ? '   ** MAINNET: real funds **' : ''}`);
console.log(`Bridge:      ${config.bridgeIndex ?? 0}, ${config.cardano.asset === 'lovelace' ? 'ADA itself' : `token ${String(config.cardano.asset).slice(0, 24)}…`}, sizes ${config.sizes.join(' / ')}`);
console.log(`Operator:    commitment ${String(config.operator.commitmentHex).slice(0, 16)}…`);
console.log(`Pays:        the sponsor, ${keys.unshieldedKeystore.getBech32Address().asString()} (DUST)`);
console.log(`Writes:      the contract address into ${file}; the maintenance key into ${keyFile} (mode 600)`);

const ref = walletStateRef(keys, { dir: stateDir });
const saved = await loadWalletState(ref);
console.log(saved ? `Resuming the sponsor from ${saved.from}.` : `No saved state for the sponsor in ${stateDir}: syncing from the start (sponsor-sync in this folder first saves time).`);
const wallet = await buildWallet(keys, saved?.state, { dir: stateDir });
try {
  const state = await syncAndSave(wallet, ref);
  const dust = state.dust.availableCoins.length > 0 ? state.dust.balance(new Date()) : 0n;
  if (dust <= 0n) stop('The sponsor holds no DUST: register its NIGHT for DUST (hot:sponsor-register) and wait for DUST first. Nothing was deployed.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`Deploy the bridge contract to Midnight ${nets!.midnight}? Proving takes a few minutes. Type DEPLOY: `);
  rl.close();
  if (answer.trim() !== 'DEPLOY') stop('Cancelled. Nothing was deployed.');

  const privateState = memoryPrivateState();
  const endpoints = hotEndpoints();
  const providers = deployProviders(new DeployWallet(wallet, keys), privateState, bridgeZkConfigPath, endpoints, NETWORK);
  console.log(`Deploying to Midnight ${nets!.midnight} (proving takes a while)...`);
  const deployed = await deployContract(providers as never, { compiledContract: CompiledBridgeForDeploy, args } as never);
  const contractAddress = (deployed as { deployTxData: { public: { contractAddress: string } } }).deployTxData.public.contractAddress;
  // The maintenance key: from the deploy's own result, else from the store Midnight.js put it in.
  const signingKey =
    (deployed as { deployTxData: { private?: { signingKey?: unknown } } }).deployTxData.private?.signingKey ?? privateState.signingKeys.get(contractAddress);
  if (signingKey !== undefined) {
    writeFileSync(
      keyFile,
      JSON.stringify({ kind: 'midnight-maintenance-key', version: 1, network: nets!.midnight, contractAddress, signingKey }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
  }
  const color = tokenColor(pureCircuits.bridgeDomain(), contractAddress);
  config.midnight = { network: nets!.midnight, contractAddress, tokenColorHex: color.hex, deployedAt: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  console.log(`Deployed at ${contractAddress}; bridged token color ${color.hex}.`);
  console.log(`Wrote the contract address into ${file}.`);
  console.log(signingKey !== undefined
    ? `Wrote the maintenance key to ${keyFile} (mode 600). Whoever holds it can change this contract: move it off this machine.`
    : 'WARNING: the deploy returned no maintenance key, so none was written.');

  const read = (await providers.publicDataProvider.queryContractState(contractAddress)) as ContractStateRead | null;
  if (read === null || read.contractState.era !== 'v9') stop('The contract state is not readable yet; check it with hot-contract-feed before pinning.');
  const onChain = ledger(read!.contractState.deserialize({ v9: ContractState }).data);
  const operator = Buffer.from(onChain.operator).toString('hex');
  console.log(`On chain:    operator ${operator.slice(0, 16)}…, sizes ${onChain.size1}/${onChain.size2}/${onChain.size3}, nothing minted (${onChain.totalMinted}).`);
  if (operator !== config.operator.commitmentHex) stop('The deployed contract holds another operator commitment than the config! Do not pin it.');
  console.log(`Next: npm run pin:bridge ${file}, rebuild, and take the config to the cold machine.`);
} finally {
  await wallet.stop().catch(() => undefined);
}
