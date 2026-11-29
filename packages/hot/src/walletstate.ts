// One saved wallet state for every hot script and the wnight CLI (MERGE-PLAN.md 4.2). Hot machine only: the chain check
// asks the indexer.
//
// Where: `.wallet-state/<network>-<unshielded address>.json` in the working folder (MIDNIGHT_WALLET_STATE_DIR overrides
// the folder). The address is public, so the early notices and the hot page can name a wallet's state without its secret.
//
// Format (wnight's version 2): the three sub-wallets' serialized states, plus `chain`: the indexer's host (never its URL,
// which can carry the Blockfrost token) and a block height and hash at the time of the save. A restore checks first that
// the same indexer still has that block. A network reset can keep the genesis hash (Preview's on 6 November 2026 did), and
// indexers number events differently (Blockfrost's Preprod ids ran 22 behind the official indexer's), so without the check
// a state from the old chain, or from another indexer, would resume from the wrong cursors. On a mismatch the wallet syncs
// afresh and the next save replaces the file.
//
// Older files are read once and saved in the new form: cold-hot's `wallet-state-<address>.json` in the working folder
// (unstamped, restored as version 1; it is removed once the new file is written), and wnight's
// `.wallet-state/<network>-<seed hash>.json`, which only a caller holding the secret can name (packages/wnight-cli).
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WalletFacade } from '@midnightntwrk/wallet-sdk';
import { indexerQuery } from './indexer.js';

export type SubWalletStates = { shielded: string; unshielded: string; dust: string };
/** Where a state was synced: the indexer's host and a block on its chain. */
export type ChainStamp = { indexer: string; height: number; blockHash: string };
export type SavedWalletState = ({ version: 1 } | { version: 2; chain: ChainStamp }) & SubWalletStates;

export const DEFAULT_STATE_DIR = '.wallet-state';

/** The state folder: MIDNIGHT_WALLET_STATE_DIR, else `.wallet-state` in the working folder. */
export const stateDir = (): string => process.env.MIDNIGHT_WALLET_STATE_DIR?.trim() || DEFAULT_STATE_DIR;

/** The new name: `<dir>/<network>-<address>.json`. */
export const stateFileFor = (network: string, address: string, dir = stateDir()): string => join(dir, `${network}-${address}.json`);

/** cold-hot's old name, in the working folder. */
export const legacyStateFile = (address: string, dir = '.'): string => join(dir, `wallet-state-${address}.json`);

/** Where to load from and save to. `legacy` lists older files to read when `file` does not exist yet. */
export type StateRef = { file: string; legacy: string[]; indexerHttpUrl: string };

export type LoadedState = { state: SavedWalletState; from: string; savedAt: Date; stamped: boolean };

const hostOf = (url: string): string => new URL(url).host;

/** A stamp for the indexer's current tip, or undefined if it can't be read. */
export const readChainStamp = async (indexerHttpUrl: string): Promise<ChainStamp | undefined> => {
  const data = await indexerQuery<{ block?: { height?: number; hash?: string } | null }>(indexerHttpUrl, '{ block { height hash } }');
  const height = data?.block?.height;
  const blockHash = data?.block?.hash;
  if (typeof height !== 'number' || height <= 0 || typeof blockHash !== 'string') return undefined;
  return { indexer: hostOf(indexerHttpUrl), height, blockHash };
};

/** Null when `stamp` is from this indexer and its block is still on the chain, else why not. */
export const checkChainStamp = async (indexerHttpUrl: string, stamp: ChainStamp): Promise<string | null> => {
  const host = hostOf(indexerHttpUrl);
  if (stamp.indexer !== host) return `it was synced against ${stamp.indexer}, not ${host}`;
  const data = await indexerQuery<{ block?: { hash?: string } | null }>(
    indexerHttpUrl,
    `{ block(offset: { height: ${Math.trunc(stamp.height)} }) { hash } }`,
  );
  const hash = data?.block?.hash;
  if (typeof hash !== 'string') return `the indexer has no block ${stamp.height} or can't be reached (was the network reset?)`;
  if (hash !== stamp.blockHash) return `block ${stamp.height} is ${hash}, not ${stamp.blockHash} (was the network reset?)`;
  return null;
};

/** Parse a saved file of any of the three kinds. Throws on anything else. */
export const parseSavedState = (text: string): SavedWalletState => {
  const d = JSON.parse(text) as Partial<SavedWalletState> & { version?: unknown; chain?: unknown };
  if (typeof d.shielded !== 'string' || typeof d.unshielded !== 'string' || typeof d.dust !== 'string') {
    throw new Error('not a saved wallet state (expected shielded, unshielded and dust)');
  }
  const parts = { shielded: d.shielded, unshielded: d.unshielded, dust: d.dust };
  if (d.version === 2) {
    const c = d.chain as Partial<ChainStamp> | undefined;
    if (!c || typeof c.indexer !== 'string' || typeof c.height !== 'number' || typeof c.blockHash !== 'string') {
      throw new Error('version 2 without a valid chain stamp');
    }
    return { version: 2, chain: { indexer: c.indexer, height: c.height, blockHash: c.blockHash }, ...parts };
  }
  if (d.version === undefined || d.version === 1) return { version: 1, ...parts }; // cold-hot's files had no version
  throw new Error(`unknown version ${String(d.version)}`);
};

export type Log = { info: (m: string) => void; warn: (m: string) => void };

/**
 * The saved state to resume from, or undefined for a fresh sync: `ref.file` if it exists, else the first legacy file that
 * does. A stamped state whose chain check fails is not used (the reason is printed), nor is an unreadable file.
 */
export const loadWalletState = async (ref: StateRef, out: Log = console): Promise<LoadedState | undefined> => {
  for (const from of [ref.file, ...ref.legacy]) {
    if (!existsSync(from)) continue;
    let state: SavedWalletState;
    try {
      state = parseSavedState(readFileSync(from, 'utf8'));
    } catch (err) {
      out.warn(`Not restoring ${from} (${err instanceof Error ? err.message : String(err)}); syncing afresh.`);
      return undefined;
    }
    if (state.version === 2) {
      const mismatch = await checkChainStamp(ref.indexerHttpUrl, state.chain);
      if (mismatch) {
        out.warn(`Not restoring ${from}: ${mismatch}. Syncing afresh.`);
        return undefined;
      }
    }
    return { state, from, savedAt: statSync(from).mtime, stamped: state.version === 2 };
  }
  return undefined;
};

/**
 * Save the wallet's state to `ref.file`, stamped with the indexer's tip, written to a temporary file and renamed so a
 * crash never leaves half a file. Returns false (and keeps the previous file) when the tip cannot be read: an unstamped
 * save could never be checked. Once the new file is written, the legacy files in `ref.legacy` are removed, since it
 * replaces them.
 */
export const saveWalletState = async (wallet: WalletFacade, ref: StateRef, out: Log = console): Promise<boolean> => {
  const chain = await readChainStamp(ref.indexerHttpUrl);
  if (!chain) {
    out.warn(`Could not read the chain tip from the indexer; not saving wallet state to ${ref.file} this time.`);
    return false;
  }
  const saved: SavedWalletState = {
    version: 2,
    chain,
    shielded: await wallet.shielded.serializeState(),
    unshielded: await wallet.unshielded.serializeState(),
    dust: await wallet.dust.serializeState(),
  };
  mkdirSync(dirname(ref.file), { recursive: true, mode: 0o700 });
  writeFileSync(`${ref.file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
  renameSync(`${ref.file}.tmp`, ref.file);
  for (const old of ref.legacy) {
    if (old !== ref.file && existsSync(old)) {
      unlinkSync(old);
      out.info(`Moved the saved state from ${old} to ${ref.file}.`);
    }
  }
  return true;
};
