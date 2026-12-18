// What a bridge moves (bridge-config.json `cardano.asset`): a Cardano token (policy id + asset name hex), or ADA itself
// ("lovelace"). Pure: no SDK, no Cardano library.
//
// With a token, the bridged amount is the token and ADA only rides along (each coin's minimum, the fees). With ADA the
// bridged amount, the minimums and the fees are all lovelace, so every check must say which lovelace it means: a lock
// coin holds exactly one size and nothing else; a payout pays exactly the size from the lock coins, and the fee comes
// from the fee wallet; the books count only the lock address's lovelace (only lock coins are there).
// The Midnight contract is the same for both: it takes cardanoAssetId(asset) and the sizes when it is deployed.
import { assetNameText } from './cardano.js';

export const LOVELACE = 'lovelace';

export const isAda = (asset: string): boolean => asset === LOVELACE;

/** A token's full unit, or ADA. */
export const isBridgeAsset = (asset: string): boolean => isAda(asset) || /^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/.test(asset);

/** Both kinds have 6 decimals (tUSDM's are assumed; ADA's are lovelace). */
const DECIMALS = 1_000_000n;

/** What people call the bridged unit: ADA, or the token's printable name (its CIP-68 label left off). */
export const unitName = (asset: string): string => (isAda(asset) ? 'ADA' : assetNameText(asset.slice(56)).replace(/ \(CIP-68 [^)]*\)$/, ''));

/** A quantity in whole units, without trailing zeros: 1000000 → "1", 1500000 → "1.5". */
export const wholeUnits = (q: bigint): string => {
  const neg = q < 0n;
  const v = neg ? -q : q;
  const frac = (v % DECIMALS).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${v / DECIMALS}${frac ? '.' + frac : ''}`;
};

/** "10 ADA", "1 tUSDM". */
export const unitsText = (q: bigint, asset: string): string => `${wholeUnits(q)} ${unitName(asset)}`;

/** The size names the scripts take (`lock 10`, `burn 10`): each size in whole units, in the config's order. */
export const sizeLabels = (sizes: readonly string[]): string[] => sizes.map((s) => wholeUnits(BigInt(s)));

/** Default sizes, in the smallest unit. ADA: 5, 50 and 500 ADA (each well above a coin's minimum ADA). */
export const TOKEN_SIZES = ['1000000', '10000000', '100000000'] as const;
export const ADA_SIZES = ['5000000', '50000000', '500000000'] as const;
/** An ADA size must cover a plain coin's minimum ADA with room to spare (about 1 ADA today). */
export const ADA_SIZE_MIN = 2_000_000n;

/** How much of the bridged unit an output (as the chain API lists it) holds. */
export const bridgedIn = (amount: readonly { unit: string; quantity: string }[], asset: string): bigint =>
  amount.filter((a) => a.unit === asset).reduce((s, a) => s + BigInt(a.quantity), 0n);

/**
 * Whether an output can be a lock coin (or a payout's leftover back to the lock address): nothing but the bridged unit
 * and ADA. With ADA that means lovelace alone; with a token, the token beside its minimum ADA.
 */
export const onlyBridged = (amount: readonly { unit: string; quantity: string }[], asset: string): boolean =>
  amount.every((a) => a.unit === LOVELACE || a.unit === asset);
