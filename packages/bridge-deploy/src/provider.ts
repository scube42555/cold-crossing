// The Midnight.js providers for one bridge deploy, on the hot wallet layer (packages/hot/src/wallet.ts, compiled into the
// root dist/ and imported as `cold-crossing/*.js`). The wallet provider is adapted from example-private-tip-jar
// (Midnight Foundation, Apache-2.0), as packages/wnight-cli/src/wallet.ts is: it balances and submits what deployContract
// hands it. The private-state store is in memory: the bridge contract has no private state, and the maintenance key
// Midnight.js stores there is taken out by bridge-deploy.ts and written where the owner chose (maintenance-key.json).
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
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type Ledger9WalletProvider,
  type MidnightProviders,
  type PrivateStateProvider,
  type TransactionAnswer,
} from '@midnight-ntwrk/midnight-js-types';
import { ttlOneHour } from '@midnight-ntwrk/midnight-js-utils';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { DefaultForkSchedule, ProtocolVersion, WalletTransaction, type WalletFacade } from '@midnightntwrk/wallet-sdk';
import * as Rx from 'rxjs';
import type { Endpoints } from 'cold-crossing/config.js';
import type { WalletKeys } from 'cold-crossing/keys.js';

type UnboundTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/** The wallet side of a deploy: balance the proven deploy with DUST (and sign any unshielded inputs), then submit. */
export class DeployWallet implements Ledger9WalletProvider {
  private readonly zswap: ZswapSecretKeys;

  constructor(
    private readonly wallet: WalletFacade,
    private readonly keys: WalletKeys,
  ) {
    this.zswap = ZswapSecretKeys.fromSeed(keys.seeds.shielded);
  }

  getCoinPublicKey(): CoinPublicKey {
    return this.zswap.coinPublicKey;
  }

  getEncryptionPublicKey(): EncPublicKey {
    return this.zswap.encryptionPublicKey;
  }

  async balanceTx(handle: LedgerTransaction<'Unbound'>, ttl: Date = ttlOneHour()): Promise<TransactionAnswer> {
    if (handle.era !== 'v9') throw new Error(`Expected a ledger 9 transaction, got ${handle.era}.`);
    const tx: UnboundTransaction = Transaction.deserialize('signature', 'proof', 'pre-binding', handle.serialize());
    const active = await this.activeProtocolVersion();
    const recipe = await this.wallet.balanceUnboundTransaction(WalletTransaction.adopt('Unbound', tx, active), { ttl });
    // Balancing may add unshielded inputs; they need the unshielded keystore's signatures, or the node refuses the
    // transaction (InputsSignaturesLengthMismatch).
    const signed = await this.wallet.signRecipe(recipe, (payload) => this.keys.unshieldedKeystore.signDataAsync(payload));
    const finalized = await this.wallet.finalizeRecipe(signed);
    const unwrapped = WalletTransaction.unwrapWithin<FinalizedTransaction>(finalized, ProtocolVersion.epochOf(active, DefaultForkSchedule.v9));
    if (unwrapped._tag === 'Left') throw unwrapped.left;
    return unwrapped.right;
  }

  async submitTx(tx: LedgerTransaction<'Finalized', 'v9'> | FinalizedTransaction): Promise<string> {
    const finalized: FinalizedTransaction = LedgerTransaction.isLedgerTransaction(tx)
      ? Transaction.deserialize('signature', 'proof', 'binding', tx.serialize())
      : tx;
    return this.wallet.submitTransaction(WalletTransaction.adopt('Finalized', finalized, await this.activeProtocolVersion()));
  }

  private async activeProtocolVersion(): Promise<ProtocolVersion.ProtocolVersion> {
    return (await Rx.firstValueFrom(this.wallet.state())).activeProtocolVersion;
  }
}

/** A private-state store in memory only: nothing is written to disk. The deploy reads the maintenance key back from it. */
export const memoryPrivateState = (): PrivateStateProvider & { signingKeys: Map<string, unknown> } => {
  const states = new Map<string, Map<string, unknown>>();
  const signingKeys = new Map<string, unknown>();
  const unsupported = async (): Promise<never> => {
    throw new Error('Exporting or importing private state is not supported here (the bridge contract has none).');
  };
  const provider: PrivateStateProvider = {
    forContract: (contractAddress) => {
      const own = states.get(contractAddress) ?? new Map<string, unknown>();
      states.set(contractAddress, own);
      return {
        contractAddress,
        set: async (id, state) => void own.set(id, state),
        get: async (id) => (own.get(id) ?? null) as never,
        remove: async (id) => void own.delete(id),
        clear: async () => own.clear(),
        exportPrivateStates: unsupported,
        importPrivateStates: unsupported,
      };
    },
    clearAll: async () => states.clear(),
    setSigningKey: async (address, key) => void signingKeys.set(address, key),
    getSigningKey: async (address) => (signingKeys.get(address) ?? null) as never,
    removeSigningKey: async (address) => void signingKeys.delete(address),
    clearSigningKeys: async () => signingKeys.clear(),
    exportSigningKeys: unsupported,
    importSigningKeys: unsupported,
  };
  return Object.assign(provider, { signingKeys });
};

export const deployProviders = (
  wallet: DeployWallet,
  privateState: PrivateStateProvider,
  zkConfigPath: string,
  endpoints: Endpoints,
  networkId: string,
): MidnightProviders<any> => {
  const zkConfigProvider = new NodeZkConfigProvider<any>(zkConfigPath);
  return {
    privateStateProvider: privateState,
    publicDataProvider: indexerPublicDataProvider(endpoints.indexerHttpUrl, endpoints.indexerWsUrl),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(endpoints.proofServer, zkConfigProvider),
    walletProvider: createLedger9WalletProvider(wallet),
    midnightProvider: createLedger9MidnightProvider((tx) => wallet.submitTx(tx)),
    config: { networkId, ttlSeconds: Number(process.env['MIDNIGHT_TX_TTL_SECONDS'] ?? 3600) },
  };
};
