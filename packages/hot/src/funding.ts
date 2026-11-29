// The funding gate (MERGE-PLAN.md 4.3), from the wnight project: "synced" is not "funded". A wallet that was never funded
// is at the chain tip with no coins. This waits for NIGHT, registers it for DUST generation, and waits until the DUST is
// worth enough to pay. A separate step after syncAndSave; the sponsor scripts keep their own flow (sponsor-register).
//
// testkit's waitForFunds does the same, but re-syncs with a fixed 90 s timeout after the faucet transfer. Indexers back their
// progress updates off to ~4 min on an idle subscription, so that check can time out although the NIGHT has arrived. The
// DUST wait below is the readiness check instead.
import type { UnshieldedKeystore, WalletFacade } from '@midnightntwrk/wallet-sdk';
import * as Rx from 'rxjs';
import { indexerQuery } from './indexer.js';
import { NIGHT, formatDust } from './txinfo.js';
import type { Log } from './walletstate.js';

type FacadeState = Awaited<ReturnType<WalletFacade['waitForSyncedState']>>;

/** 1 DUST is 10^15 SPECK. */
const SPECK_PER_DUST = 10n ** 15n;

/** How long to wait for a human to visit the faucet, and for DUST to accrue. MIDNIGHT_FUND_TIMEOUT_MS, default 30 min. */
export const fundTimeoutMs = (): number => Number(process.env.MIDNIGHT_FUND_TIMEOUT_MS ?? 30 * 60_000);

/** The DUST a wallet must hold before it transacts: enough for a contract deploy. MIDNIGHT_MIN_DUST, in DUST (default 60). */
export const minDustSpeck = (): bigint =>
  BigInt(Math.round(Number(process.env.MIDNIGHT_MIN_DUST ?? '60') * 1e6)) * (SPECK_PER_DUST / 10n ** 6n);

const hasNight = (s: FacadeState) => Object.values(s.unshielded.balances).some((v) => v > 0n);

/** The indexer's latest block time, or undefined while it can't be read. */
const latestBlockTime = async (indexerHttpUrl: string, timeoutMs: number): Promise<Date | undefined> => {
  const data = await indexerQuery<{ block?: { timestamp?: number } | null }>(indexerHttpUrl, '{ block { timestamp } }', Math.max(1, timeoutMs));
  const ts = data?.block?.timestamp;
  return typeof ts === 'number' ? new Date(ts) : undefined;
};

/**
 * Wait until the wallet holds at least one spendable DUST coin and its DUST is worth at least `minSpeck` at the latest
 * block's time, which is when the wallet values it while balancing. A freshly registered wallet holds a coin worth almost
 * nothing, too little to pay ("could not balance dust").
 */
export const waitForDust = async (
  wallet: WalletFacade,
  indexerHttpUrl: string,
  out: Log,
  { timeoutMs = 180_000, minSpeck = minDustSpeck() }: { timeoutMs?: number; minSpeck?: bigint } = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  out.info(`Waiting for a spendable DUST coin (timeout ${Math.round(timeoutMs / 1000)} s)...`);
  let latest = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.filter((s: FacadeState) => s.dust.availableCoins.length >= 1),
      Rx.take(1),
      Rx.timeout({ each: timeoutMs, with: () => Rx.throwError(() => new Error(`No spendable DUST coin within ${Math.round(timeoutMs / 1000)} s`)) }),
    ),
  );
  out.info(`Waiting for at least ${formatDust(minSpeck)} DUST at the latest block...`);
  let lastLogged = 0;
  for (;;) {
    const blockTime = await latestBlockTime(indexerHttpUrl, Math.min(10_000, deadline - Date.now()));
    const balance = blockTime ? latest.dust.balance(blockTime) : 0n;
    if (balance >= minSpeck) break;
    if (Date.now() > deadline) throw new Error(`DUST at ${formatDust(balance)}, below ${formatDust(minSpeck)}, after ${Math.round(timeoutMs / 1000)} s`);
    if (Date.now() - lastLogged >= 60_000) {
      out.info(`  DUST ${formatDust(balance)} / ${formatDust(minSpeck)}`);
      lastLogged = Date.now();
    }
    await new Promise((r) => setTimeout(r, 5_000));
    latest = await Rx.firstValueFrom(wallet.state());
  }
  out.info('DUST ready.');
};

const DUST_REGISTRATION_RETRY_ATTEMPTS = 10;
const DUST_REGISTRATION_RETRY_DELAY_MS = 2_000;
const PROTOCOL_VERSION_MISMATCH_TAG = '@midnightntwrk/wallet-sdk-abstractions/WalletTransaction/ProtocolVersionMismatchError';

const isProtocolVersionMismatch = (err: unknown): boolean =>
  err != null && typeof err === 'object' && (err as { _tag?: unknown })._tag === PROTOCOL_VERSION_MISMATCH_TAG;

/**
 * Wallet SDK 2.0 can throw ProtocolVersionMismatchError on a registration made while the facade is crossing a protocol
 * boundary (midnight-examples#93). The gate waits for the facade to settle first; this retry is the backstop for a crossing
 * that lands between that read and the call.
 */
const registerRetrying = async <T>(label: string, out: Log, register: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await register();
    } catch (err) {
      if (!isProtocolVersionMismatch(err) || attempt >= DUST_REGISTRATION_RETRY_ATTEMPTS) throw err;
      out.warn(`${label}: DUST registration hit ProtocolVersionMismatchError (attempt ${attempt}/${DUST_REGISTRATION_RETRY_ATTEMPTS}); retrying`);
      await new Promise((r) => setTimeout(r, DUST_REGISTRATION_RETRY_DELAY_MS));
    }
  }
};

export type FundingGateOptions = {
  /** Faucet page printed while a new wallet waits for NIGHT. */
  faucet: string;
  /** Names the wallet in log lines. */
  label?: string;
  /** Register the wallet's NIGHT for DUST generation (default true). False for a wallet that must hold NIGHT but no DUST. */
  registerDust?: boolean;
};

/**
 * Hold until the wallet can pay for transactions on a remote network. Returns at once when it already can, so only a new
 * wallet sees the faucet prompt.
 */
export const waitForNightThenDust = async (
  wallet: WalletFacade,
  keystore: UnshieldedKeystore,
  indexerHttpUrl: string,
  out: Log,
  { faucet, label = 'wallet', registerDust = true }: FundingGateOptions,
): Promise<void> => {
  const address = String(keystore.getBech32Address());
  const timeout = fundTimeoutMs();
  // Bounded peek: if state() hasn't emitted yet, assume "not funded" and fall into the wait below, which has its own timeout.
  const current = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.timeout({ each: 30_000, with: () => Rx.of(null) }),
      Rx.catchError(() => Rx.of(null)),
    ),
  );
  if (current === null || !hasNight(current)) {
    out.info(`Fund ${label} with tNIGHT at ${faucet}; the run continues once it arrives.`);
    out.info(`  address: ${address}`);
    if (!registerDust) out.info('  This wallet must NOT have DUST delegated: send tNIGHT only.');
    await Rx.firstValueFrom(
      wallet.state().pipe(
        Rx.filter(hasNight),
        Rx.take(1),
        Rx.timeout({ each: timeout, with: () => Rx.throwError(() => new Error(`No NIGHT at ${address} within ${Math.round(timeout / 1000)} s`)) }),
      ),
    );
  }
  if (!registerDust) {
    out.info(`${label}: NIGHT present; not registering it for DUST, by design.`);
    return;
  }
  // Registration needs the facade settled on one side of a protocol boundary. Bounded overall (`first`, not `each`): the
  // state keeps emitting while the wallets cross, so a per-emission timeout would never fire on a stall.
  let lastProtocol: FacadeState['protocol'] | undefined;
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.tap((s: FacadeState) => {
        lastProtocol = s.protocol;
      }),
      Rx.filter((s: FacadeState) => s.protocol._tag === 'Settled'),
      Rx.timeout({
        first: timeout,
        with: () =>
          Rx.throwError(() => {
            const p = lastProtocol as { _tag: string; behind?: string[] } | undefined;
            const behind = p?._tag === 'Crossing' && p.behind ? ` (${p.behind.join(', ')} behind)` : '';
            return new Error(`${label}: wallets still crossing a protocol boundary after ${Math.round(timeout / 1000)} s${behind}`);
          }),
      }),
    ),
  );
  const unregistered = state.unshielded.availableCoins.filter((coin) => coin.utxo.type === NIGHT && !coin.meta.registeredForDustGeneration);
  if (state.dust.balance(new Date()) === 0n && unregistered.length > 0) {
    out.info(`${label}: registering ${unregistered.length} NIGHT UTXO(s) for DUST generation...`);
    const recipe = await registerRetrying(label, out, () =>
      wallet.registerNightUtxosForDustGeneration(unregistered, keystore.getPublicKey(), (payload) => keystore.signDataAsync(payload)),
    );
    const txId = await wallet.submitTransaction(await wallet.finalizeRecipe(recipe));
    out.info(`${label}: DUST registration submitted (${txId}).`);
  }
  await waitForDust(wallet, indexerHttpUrl, out, { timeoutMs: timeout });
  out.info(`${label}: funded and ready.`);
};
