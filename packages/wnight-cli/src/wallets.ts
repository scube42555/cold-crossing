// Shared setup for the CLI scripts: Preprod-only guard, wallets A and B from
// .env, DUST registration, providers, and the saved deployment.
//
// Run directly (`npm run wallets`, or `npm run wallets -- B` for one) to print
// the wallets' addresses and balances, registering their tNIGHT for DUST if
// needed. Each run saves the synced state, so later scripts start quickly.

import 'dotenv/config';
import './proofserverenv.js'; // before anything reads the endpoints: MIDNIGHT_PROOF_SERVER still works
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import pino from 'pino';
import { unshieldedToken } from '@midnight-ntwrk/midnight-js-protocol/v9';
import { MidnightBech32m, ShieldedAddress } from '@midnightntwrk/wallet-sdk';
import { NETWORK, hotEndpoints, type Endpoints } from 'cold-crossing/config.js';
import { waitForNightThenDust } from 'cold-crossing/funding.js';
import { MidnightWalletProvider, savedStateFor, type WalletSecret } from './wallet.js';
import { buildProviders, ledgerState, type WnightProviders } from './providers.js';
import { ledger, zkConfigPath, type Ledger } from '../../contract/src/index.js';

// The indexer client needs a global WebSocket under Node.
(globalThis as any).WebSocket = WebSocket;

export const logger = pino({
  level: process.env['LOG_LEVEL'] ?? 'info',
  transport: { target: 'pino-pretty' },
});

/** 1 NIGHT = 10^6 STAR. Contract amounts are in STAR. */
export const STAR_PER_NIGHT = 1_000_000n;
export const NIGHT_RAW = unshieldedToken().raw;

/** Parse a decimal tNIGHT amount ("100", "0.5") into STAR. */
export function parseNight(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`Not a tNIGHT amount: '${s}' (up to 6 decimals)`);
  return BigInt(m[1]!) * STAR_PER_NIGHT + BigInt((m[2] ?? '').padEnd(6, '0'));
}

export function formatNight(star: bigint): string {
  return `${star / STAR_PER_NIGHT}.${(star % STAR_PER_NIGHT).toString().padStart(6, '0')}`;
}

/** What the CLI needs to know about the network: the endpoints come from the hot layer's one config (core/config.ts). */
export type NetworkConfig = { networkId: string; endpoints: Endpoints; faucet: string };

/**
 * The network config, refusing anything but Preprod. This project must never
 * submit to Mainnet (real funds) and is only set up for Preprod.
 */
export function preprodConfig(): NetworkConfig {
  const network = process.env['MIDNIGHT_NETWORK'];
  if (network !== 'preprod' || NETWORK !== 'preprod') {
    throw new Error(`MIDNIGHT_NETWORK must be 'preprod' (got '${network ?? ''}'). This project targets Preprod only.`);
  }
  return { networkId: NETWORK, endpoints: hotEndpoints(), faucet: 'https://midnight-tmnight-preprod.nethermind.dev/' };
}

/** The network config for the bridge's Midnight side, refusing anything but Preview (BRIDGE-DESIGN.md: test networks only). */
export function previewConfig(): NetworkConfig {
  const network = process.env['MIDNIGHT_NETWORK'];
  if (network !== 'preview' || NETWORK !== 'preview') {
    throw new Error(`MIDNIGHT_NETWORK must be 'preview' (got '${network ?? ''}'). The bridge's Midnight side is on Preview only.`);
  }
  return { networkId: NETWORK, endpoints: hotEndpoints(), faucet: 'https://midnight-tmnight-preview.nethermind.dev/' };
}

/** Decode a Bech32m shielded address, refusing any other address kind or network. */
export function parseShieldedAddress(s: string | undefined, networkId: string, usage: string): ShieldedAddress {
  if (!s) throw new Error(`Missing recipient shielded address.\n${usage}`);
  try {
    return ShieldedAddress.codec.decode(networkId, MidnightBech32m.parse(s.trim()));
  } catch (err) {
    throw new Error(
      `'${s}' is not a ${networkId} shielded address (expected mn_shield-addr_${networkId}1...): ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

export type WalletLabel = 'A' | 'B';

/** Wallet secret from MNEMONIC_<label> (e.g. a Lace recovery phrase) or SEED_<label> (hex). */
function secretFor(label: WalletLabel): WalletSecret {
  const mnemonic = process.env[`MNEMONIC_${label}`]?.trim().replace(/\s+/g, ' ');
  const seed = process.env[`SEED_${label}`]?.trim();
  if (mnemonic && seed) throw new Error(`Set only one of MNEMONIC_${label} or SEED_${label}.`);
  if (mnemonic) {
    const words = mnemonic.split(' ').length;
    if (![12, 15, 18, 21, 24].includes(words)) throw new Error(`MNEMONIC_${label} has ${words} words; expected 12-24.`);
    return { kind: 'mnemonic', value: mnemonic };
  }
  if (!seed) throw new Error(`Set MNEMONIC_${label} or SEED_${label}. Copy .env.example to .env and fill it in.`);
  if (!/^[0-9a-fA-F]{64}$/.test(seed)) throw new Error(`SEED_${label} must be 64 hex characters (32 bytes), no 0x.`);
  return { kind: 'seed', value: seed };
}

/**
 * Build, start and sync wallet A or B, then make sure it can pay fees.
 *
 * Fees are paid in DUST only. A wallet that already holds spendable DUST (for
 * example DUST designated to it from NIGHT held elsewhere) is ready as is, and
 * needs no tNIGHT of its own. Otherwise this waits for faucet tNIGHT, prints
 * the address and faucet URL, registers the tNIGHT for DUST and waits for it.
 */
export async function openWallet(label: WalletLabel, config = preprodConfig()): Promise<MidnightWalletProvider> {
  const w = await MidnightWalletProvider.build(logger, secretFor(label));
  // A fresh Preprod wallet's first sync takes several minutes.
  const state = await w.sync();
  const dust = state.dust.availableCoins.length > 0 ? state.dust.balance(new Date()) : 0n;
  if (dust > 0n) {
    logger.info(`wallet ${label}: has ${dust} specks of DUST; no tNIGHT needed to pay fees.`);
  } else {
    await waitForNightThenDust(w.wallet, w.unshieldedKeystore, config.endpoints.indexerHttpUrl, logger, {
      faucet: config.faucet,
      label: `wallet ${label}`,
    });
  }
  return w;
}

/** What a later step does with each wallet, for the early sync warning. */
const LATER_USE: Record<WalletLabel, string> = {
  A: 'deploy, deposit, consolidate and transfer use wallet A',
  B: 'redeem and wasm-transfer use wallet B',
};
const DAY_MS = 24 * 3600_000;

/**
 * Warn at the start of a script when the OTHER wallet would need a long sync in a later step: it has no saved state
 * (a first sync on Preprod takes minutes to hours) or the saved state is over a day old. The sync can then run now,
 * in another terminal, while this script works with its own wallet. Silent when that wallet is not set in .env.
 */
export function warnIfOtherWalletUnsynced(using: WalletLabel, _config = preprodConfig()): void {
  const other: WalletLabel = using === 'A' ? 'B' : 'A';
  let info: ReturnType<typeof savedStateFor>;
  try {
    info = savedStateFor(secretFor(other));
  } catch {
    return; // wallet not configured: nothing later can use it either
  }
  const how = `Sync it now in another terminal (safe: this run uses only wallet ${using}): npm run wallets -- ${other}`;
  if (!info.savedAt) {
    logger.warn(`Wallet ${other} has never been synced here (no saved state). Later steps (${LATER_USE[other]}) will first sync it from scratch, which takes minutes to hours on Preprod. ${how}`);
  } else if (Date.now() - info.savedAt.getTime() > DAY_MS) {
    const days = ((Date.now() - info.savedAt.getTime()) / DAY_MS).toFixed(1);
    logger.info(`Wallet ${other} was last synced ${days} days ago${info.height ? ` (block ${info.height})` : ''}; its next use (${LATER_USE[other]}) catches up first. ${how}`);
  }
}

export function providersFor(w: MidnightWalletProvider, config: NetworkConfig): WnightProviders {
  return buildProviders(w, zkConfigPath, config);
}

// ---------------------------------------------------------------------------
// The deployment this project uses (written by deploy.ts).

export type Deployment = { networkId: string; contractAddress: string; wnightColor: string; deployedAt: string };

const DEPLOYMENT_FILE = fileURLToPath(new URL('../.deployment.json', import.meta.url));

export function saveDeployment(d: Deployment): void {
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(d, null, 2) + '\n');
  logger.info(`Saved deployment to ${DEPLOYMENT_FILE}`);
}

export function loadDeployment(config: NetworkConfig): Deployment {
  if (!existsSync(DEPLOYMENT_FILE)) throw new Error('No .deployment.json; run `npm run deploy` first.');
  const d = JSON.parse(readFileSync(DEPLOYMENT_FILE, 'utf8')) as Deployment;
  if (d.networkId !== config.networkId) {
    throw new Error(`.deployment.json is for '${d.networkId}', not '${config.networkId}'.`);
  }
  return d;
}

export async function readLedger(providers: WnightProviders, contractAddress: string): Promise<Ledger> {
  return ledger(ledgerState(await providers.publicDataProvider.queryContractState(contractAddress)));
}

export async function logBalances(label: string, w: MidnightWalletProvider, wnightColor?: string): Promise<void> {
  const s = await w.wallet.waitForSyncedState();
  const night = s.unshielded.balances[NIGHT_RAW] ?? 0n;
  const wn = wnightColor ? (s.shielded.balances[wnightColor] ?? 0n) : undefined;
  logger.info(
    `${label}: tNIGHT ${formatNight(night)}` +
      (wn !== undefined ? `, wNIGHT ${formatNight(wn)}` : '') +
      `, DUST ${s.dust.balance(new Date())} specks`,
  );
}

export function logLedger(l: Ledger): void {
  logger.info(
    `contract: totalLocked ${formatNight(l.totalLocked)}, totalMinted ${formatNight(l.totalMinted)}, ` +
      `deposits ${l.deposits}, redeemed coins ${l.redeemed.size()}`,
  );
  if (l.totalLocked !== l.totalMinted) logger.error('INVARIANT BROKEN: totalLocked != totalMinted');
}

/** Run `main` as a script: always stop the wallets, set the exit code. */
export async function runScript(main: (opened: MidnightWalletProvider[]) => Promise<void>): Promise<void> {
  const opened: MidnightWalletProvider[] = [];
  try {
    await main(opened);
  } catch (err) {
    logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  } finally {
    for (const w of opened) await w.stop().catch(() => undefined);
  }
}

// `npm run wallets [-- A|B]`: show the wallets, funding and registering DUST as needed.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runScript(async (opened) => {
    const config = preprodConfig();
    const color = existsSync(DEPLOYMENT_FILE) ? loadDeployment(config).wnightColor : undefined;
    // `npm run wallets -- B` syncs only B (for example while another script uses A).
    const asked = process.argv.slice(2).map((a) => a.toUpperCase());
    if (asked.some((a) => a !== 'A' && a !== 'B')) throw new Error('Usage: npm run wallets [-- A | B]');
    const labels = (['A', 'B'] as const).filter((l) => asked.length === 0 || asked.includes(l));
    for (const label of labels) {
      const w = await openWallet(label, config);
      opened.push(w);
      logger.info(`wallet ${label} unshielded: ${String(w.unshieldedKeystore.getBech32Address())}`);
      logger.info(`wallet ${label} shielded:   ${MidnightBech32m.encode(config.networkId, w.getShieldedAddress()).asString()}`);
      await logBalances(`wallet ${label}`, w, color);
    }
  });
}
