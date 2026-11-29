// This file is part of example-private-tip-jar (copied into wnight; Apache-2.0).
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// cold-crossing: the wallet is now built, restored, synced and saved by the hot wallet layer (packages/hot/src/wallet.ts,
// MERGE-PLAN.md 4.2-4.4), imported compiled from the root dist/ as `cold-crossing/*.js` (tsconfig.json `paths`; run
// `npm run build` in the repo root first). What stays here is what Midnight.js needs: the Ledger9WalletProvider that
// balances and submits contract calls, and helpers for the CLI's wallets A and B.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CoinPublicKey,
  type EncPublicKey,
  type FinalizedTransaction,
  type PreBinding,
  type Proof,
  type SignatureEnabled,
  Transaction,
  ZswapSecretKeys,
} from '@midnight-ntwrk/midnight-js-protocol/v9';
import {
  LedgerTransaction,
  type Ledger9WalletProvider,
  type TransactionAnswer,
} from '@midnight-ntwrk/midnight-js-types';
import { ttlOneHour } from '@midnight-ntwrk/midnight-js-utils';
import {
  DefaultForkSchedule,
  ProtocolVersion,
  WalletTransaction,
  WalletFacade,
  type UnshieldedKeystore,
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
} from '@midnightntwrk/wallet-sdk';
import * as Rx from 'rxjs';
import type { Logger } from 'pino';
import { NETWORK } from 'cold-crossing/config.js';
import { deriveWalletKeys, seedFromHex, seedFromMnemonic, type WalletKeys } from 'cold-crossing/keys.js';
import {
  buildWallet,
  loadWalletState,
  saveWalletState,
  syncAndSave,
  walletStateRef,
  type StateRef,
  type SyncedState,
} from 'cold-crossing/wallet.js';
import { parseSavedState } from 'cold-crossing/walletstate.js';
import { wasmProverConfig } from 'cold-crossing/wasmprover.js';

// A proven, not yet bound ledger 9 transaction: what a contract call or deploy
// hands the wallet to balance.
type UnboundTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/**
 * Midnight.js 5 passes transactions as era-tagged byte handles. Decode a proven
 * one into the ledger 9 transaction the wallet SDK balances.
 */
export function unboundFromHandle(handle: LedgerTransaction<'Unbound'>): UnboundTransaction {
  if (handle.era !== 'v9') throw new Error(`expected a ledger 9 transaction, got ${handle.era}`);
  return Transaction.deserialize('signature', 'proof', 'pre-binding', handle.serialize());
}

/** The secret a wallet is built from: a hex seed or a BIP-39 mnemonic. */
export type WalletSecret = { kind: 'seed'; value: string } | { kind: 'mnemonic'; value: string };

/**
 * The shared wallet state folder: the repo root's `.wallet-state/`, where `npm run hot:*` (run from the repo root) keeps
 * the sponsor's, so a wallet synced by either side is resumed by the other. MIDNIGHT_WALLET_STATE_DIR overrides it.
 */
export const STATE_DIR = process.env['MIDNIGHT_WALLET_STATE_DIR']?.trim() || fileURLToPath(new URL('../../../.wallet-state/', import.meta.url));

/** The wnight CLI's old state folder, read once by `wnightLegacyFile`. */
const OLD_STATE_DIR = fileURLToPath(new URL('../.wallet-state/', import.meta.url));

/** The master seed the wallet is derived from: a mnemonic as BIP-39 (no passphrase, as testkit did), or the hex seed. */
function masterSeedOf(secret: WalletSecret): Uint8Array {
  return secret.kind === 'mnemonic' ? seedFromMnemonic(secret.value) : seedFromHex(secret.value);
}

/**
 * The file the wnight CLI saved this wallet to before cold-crossing: `.wallet-state/<network>-<16 hex of SHA-256 of the
 * master seed as testkit wrote it>.json` in this package. Only a caller holding the secret can name it.
 */
function wnightLegacyFile(secret: WalletSecret, masterSeed: Uint8Array): string {
  const asTestkit = secret.kind === 'mnemonic' ? Buffer.from(masterSeed).toString('hex') : secret.value;
  const id = createHash('sha256').update(asTestkit).digest('hex').slice(0, 16);
  return join(OLD_STATE_DIR, `${NETWORK}-${id}.json`);
}

/** Derive the wallet's keys and its state reference (new name, plus both old names to read once). */
function keysAndState(secret: WalletSecret): { keys: WalletKeys; ref: StateRef } {
  const masterSeed = masterSeedOf(secret);
  const legacy = wnightLegacyFile(secret, masterSeed);
  const keys = deriveWalletKeys(masterSeed);
  masterSeed.fill(0);
  return { keys, ref: walletStateRef(keys, { dir: STATE_DIR, extraLegacy: [legacy] }) };
}

export class MidnightWalletProvider implements Ledger9WalletProvider {
  readonly wallet: WalletFacade;
  readonly unshieldedKeystore: UnshieldedKeystore;

  private readonly zswapSecretKeys: ZswapSecretKeys;

  private constructor(
    private readonly logger: Logger,
    wallet: WalletFacade,
    keys: WalletKeys,
    /** Where this wallet's state is saved (the shared `.wallet-state/`). */
    readonly stateRef: StateRef,
    /** Whether the build resumed from a saved state (false: a first sync). */
    readonly resumed: boolean,
  ) {
    this.wallet = wallet;
    this.unshieldedKeystore = keys.unshieldedKeystore;
    this.zswapSecretKeys = ZswapSecretKeys.fromSeed(keys.seeds.shielded);
  }

  getCoinPublicKey(): CoinPublicKey {
    return this.zswapSecretKeys.coinPublicKey;
  }

  getEncryptionPublicKey(): EncPublicKey {
    return this.zswapSecretKeys.encryptionPublicKey;
  }

  // Wallet SDK 2 balances and submits handles adopted at the chain's current
  // protocol version, and hands back a handle to unwrap. The keys come from the
  // seeds the wallet was started with, so balancing no longer takes them.
  async balanceTx(
    handle: LedgerTransaction<'Unbound'>,
    ttl: Date = ttlOneHour(),
  ): Promise<TransactionAnswer> {
    const tx = unboundFromHandle(handle);
    const active = await this.activeProtocolVersion();
    const recipe = await this.wallet.balanceUnboundTransaction(
      WalletTransaction.adopt('Unbound', tx, active),
      { ttl },
    );
    // Balancing may add unshielded inputs (e.g. NIGHT spent to fund a
    // contract's receiveUnshielded). Those inputs need signatures from the
    // unshielded keystore; without this step the node rejects the transaction
    // with InputsSignaturesLengthMismatch (Custom error 192).
    const signed = await this.wallet.signRecipe(recipe, (payload) =>
      this.unshieldedKeystore.signDataAsync(payload),
    );
    const finalized = await this.wallet.finalizeRecipe(signed);
    const accepted = ProtocolVersion.epochOf(active, DefaultForkSchedule.v9);
    const unwrapped = WalletTransaction.unwrapWithin<FinalizedTransaction>(finalized, accepted);
    if (unwrapped._tag === 'Left') throw unwrapped.left;
    return unwrapped.right;
  }

  async submitTx(tx: LedgerTransaction<'Finalized', 'v9'> | FinalizedTransaction): Promise<string> {
    const finalized: FinalizedTransaction = LedgerTransaction.isLedgerTransaction(tx)
      ? Transaction.deserialize('signature', 'proof', 'binding', tx.serialize())
      : tx;
    const active = await this.activeProtocolVersion();
    return this.wallet.submitTransaction(WalletTransaction.adopt('Finalized', finalized, active));
  }

  private async activeProtocolVersion(): Promise<ProtocolVersion.ProtocolVersion> {
    return (await Rx.firstValueFrom(this.wallet.state())).activeProtocolVersion;
  }

  /** This wallet's own shielded address, for self-transfers. */
  getShieldedAddress(): ShieldedAddress {
    return new ShieldedAddress(
      ShieldedCoinPublicKey.fromHexString(this.getCoinPublicKey()),
      ShieldedEncryptionPublicKey.fromHexString(this.getEncryptionPublicKey()),
    );
  }

  /**
   * Send `amount` of `tokenType` from this wallet back to itself.
   *
   * You don't need this to pay a contract. A coin a circuit `receiveShielded`s
   * is a NEW coin the transaction creates: pass `freshCoin(color, value)` from
   * src/test/coins.ts, and the wallet pays for it from whichever
   * coins it selects and makes change. That pays an exact amount, and since
   * the nonce is fresh, nobody who knows your wallet's coins (whoever minted or
   * sent them) can recognise it. Earlier examples did a self-transfer like
   * this before every deposit to get the same effect.
   *
   * What it is for: reshaping the wallet itself, for example to hold a coin of
   * an exact value for a test.
   */
  async splitShieldedCoin(
    tokenType: string,
    amount: bigint,
    ttl: Date = ttlOneHour(),
  ): Promise<void> {
    const balanceOf = async (): Promise<bigint> => {
      const state = await this.wallet.waitForSyncedState();
      return state.shielded.balances[tokenType] ?? 0n;
    };
    // A self-transfer is value preserving for this token (fees are paid in
    // DUST), so the pre-transfer balance is what we wait to see come back.
    const expected = await balanceOf();

    this.logger.info(`Self-transferring ${amount} of ${tokenType.slice(0, 16)}… to re-nonce`);
    const recipe = await this.wallet.transferTransaction(
      [
        {
          type: 'shielded',
          outputs: [{ type: tokenType, receiverAddress: this.getShieldedAddress(), amount }],
        },
      ],
      { ttl, payFees: true },
    );
    const signed = await this.wallet.signRecipe(recipe, (payload) =>
      this.unshieldedKeystore.signDataAsync(payload),
    );
    const finalized = await this.wallet.finalizeRecipe(signed);
    await this.wallet.submitTransaction(finalized);

    // submitTransaction returns once the transaction is accepted, not once it
    // is on chain and indexed. Until then the input coin is spent and the
    // replacement is not visible yet, so wait for the balance to reappear
    // before anyone tries to use the new coin.
    const deadline = Date.now() + 300_000;
    for (;;) {
      if ((await balanceOf()) === expected) {
        this.logger.info('Re-nonced coin is visible; split complete');
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`Split of ${tokenType} did not settle within 300s`);
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  /** Sync fully (hot's syncAndSave: progress lines, saves every few minutes and on Ctrl-C, stall timeout). */
  async sync(): Promise<SyncedState> {
    return syncAndSave(this.wallet, this.stateRef);
  }

  /** Save the wallet's state now (stamped with the chain tip). */
  async save(): Promise<boolean> {
    return saveWalletState(this.wallet, this.stateRef, this.logger);
  }

  async stop(): Promise<void> {
    return this.wallet.stop();
  }

  /**
   * Build and start a wallet provider from a seed or mnemonic, resuming its saved state from the shared `.wallet-state/`
   * (or from the wnight CLI's or cold-hot's older file, which the next save replaces). A fresh wallet's DUST sync starts
   * at the ledger 9 fork. MIDNIGHT_PROVER=wasm proves the wallet's own transactions in-process.
   */
  static async build(logger: Logger, secret: WalletSecret): Promise<MidnightWalletProvider> {
    const { keys, ref } = keysAndState(secret);
    const saved = await loadWalletState(ref, logger);
    if (saved) logger.info(`Resuming from ${saved.from}${saved.stamped ? '' : ' (no chain stamp yet; it gets one on the next save)'}.`);
    else logger.info(`No saved state for this wallet (${ref.file}): syncing from the start.`);
    const extraConfig = process.env['MIDNIGHT_PROVER'] === 'wasm' ? wasmProverConfig(logger) : undefined;
    const wallet = await buildWallet(keys, saved?.state, { dir: STATE_DIR, extraConfig });
    logger.info(`Wallet built from ${secret.kind}; address ${keys.unshieldedKeystore.getBech32Address().asString()}`);
    return new MidnightWalletProvider(logger, wallet, keys, ref, saved !== undefined);
  }
}

/**
 * What is saved for a wallet, without building or syncing it: the state file and, when there is one, when it was
 * saved and at which block. Used to warn early that a later step will need a sync.
 */
export function savedStateFor(secret: WalletSecret): { file: string; savedAt?: Date; height?: number } {
  const { ref } = keysAndState(secret);
  for (const file of [ref.file, ...ref.legacy]) {
    if (!existsSync(file)) continue;
    const savedAt = statSync(file).mtime;
    try {
      const saved = parseSavedState(readFileSync(file, 'utf8'));
      return { file, savedAt, height: saved.version === 2 ? saved.chain.height : undefined };
    } catch {
      return { file, savedAt };
    }
  }
  return { file: ref.file };
}
