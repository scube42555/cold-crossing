// Deploy bridge.compact to the bridge's Midnight network (bridge-config.json `midnight.network`: preview, preprod, or
// mainnet with ALLOW_MAINNET=1; MIDNIGHT_NETWORK must match) from wallet A (BRIDGE-DESIGN.md phase B3, step c), with the constructor
// arguments from bridge-config.json (hot:bridge-config): the operator's commitment, the Cardano asset id and the sizes.
// Writes the contract's address and the bridged token's color back into bridge-config.json.
//   npm run -w @cold-crossing/wnight-cli bridge-deploy -- [path/to/bridge-config.json]
// Wallet A pays the fee in DUST; if it has none, this prints its address (and a test network's faucet) and waits.
//   MIDNIGHT_WALLET_STATE_DIR=... resumes wallet A from a saved state elsewhere (this runs in packages/wnight-cli).
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { CompiledBridgeForDeploy, bridgeZkConfigPath, ledger, pureCircuits } from '../../contract/src/bridge.js';
import { tokenColor } from '../../contract/src/test/coins.js';
import { buildProviders, ledgerState } from './providers.js';
import { type NetworkConfig, logger, openWallet, runScript } from './wallets.js';
import { NETWORK, hotEndpoints } from 'cold-crossing/config.js';
import { bridgeNetworksHere } from 'cold-crossing/bridgenet.js';

const file = resolve(process.argv[2] ?? 'bridge-config.json');
const config = JSON.parse(readFileSync(file, 'utf8'));
if (config.kind !== 'bridge-config' || config.version !== 1) throw new Error(`${file} is not a bridge-config file (version 1) from hot:bridge-config.`);
if (config.midnight?.contractAddress) throw new Error(`${file} already names a deployed contract (${config.midnight.contractAddress}). Use a fresh config to deploy again.`);
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
// The networks the config was made for (hot:bridge-config --cardano / --midnight), checked against MIDNIGHT_NETWORK.
const nets = bridgeNetworksHere(config, NETWORK, process.env['ALLOW_MAINNET'] === '1');
const FAUCETS: Record<string, string> = {
  preview: 'https://midnight-tmnight-preview.nethermind.dev/',
  preprod: 'https://midnight-tmnight-preprod.nethermind.dev/',
  mainnet: '(no faucet on mainnet: send NIGHT to this address from your own wallet)',
};
const netConfig: NetworkConfig = { networkId: NETWORK, endpoints: hotEndpoints(), faucet: FAUCETS[nets.midnight]! };
const args = [bytes(config.operator.commitmentHex), bytes(config.cardanoAssetIdHex), ...config.sizes.map((s: string) => BigInt(s))];
if (args[0]!.length !== 32 || args[1]!.length !== 32 || args.length !== 5) throw new Error(`${file}: the commitment, the asset id or the sizes are malformed.`);

await runScript(async (opened) => {
  const net = netConfig;
  logger.info(`Network: ${nets.label}`);
  const a = await openWallet('A', net);
  opened.push(a);
  const providers = buildProviders(a, bridgeZkConfigPath, net);
  logger.info(`Deploying bridge.compact to Midnight ${nets.midnight} (proving takes a while)...`);
  const deployed = await deployContract(providers as never, { compiledContract: CompiledBridgeForDeploy, args } as never);
  const contractAddress = (deployed as { deployTxData: { public: { contractAddress: string } } }).deployTxData.public.contractAddress;
  const color = tokenColor(pureCircuits.bridgeDomain(), contractAddress);
  logger.info(`Deployed at ${contractAddress}; bridged token color ${color.hex}`);
  config.midnight = { network: nets.midnight, contractAddress, tokenColorHex: color.hex, deployedAt: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  const state = ledger(ledgerState(await providers.publicDataProvider.queryContractState(contractAddress)));
  logger.info(`On chain: operator ${Buffer.from(state.operator).toString('hex').slice(0, 16)}…, sizes ${state.size1}/${state.size2}/${state.size3}, nothing minted (${state.totalMinted}).`);
  if (Buffer.from(state.operator).toString('hex') !== config.operator.commitmentHex) throw new Error('The deployed contract holds another operator commitment than bridge-config.json!');
  logger.info(`Wrote the contract address into ${file}.`);
});
