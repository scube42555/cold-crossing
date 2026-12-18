// Which networks a bridge joins, from its bridge-config.json (`cardano.network`, `midnight.network`). Pure.
//
// Every bridge script takes the pair from the config, never from a default: a test bridge and a mainnet bridge can sit
// side by side in their own folders. The pairs allowed are the ones that make sense: test with test, mainnet with
// mainnet. Mainnet needs ALLOW_MAINNET=1 (read by the caller), as the Midnight scripts do (config.ts).
import { type CardanoNetwork, CARDANO_NETWORKS, cardanoNetworkOf } from './cardano.js';

export type MidnightBridgeNetwork = 'preview' | 'preprod' | 'mainnet';
export const MIDNIGHT_BRIDGE_NETWORKS: readonly MidnightBridgeNetwork[] = ['preview', 'preprod', 'mainnet'];

/** Cardano network → the Midnight networks it may be bridged to. */
const PAIRS: Record<CardanoNetwork, readonly MidnightBridgeNetwork[]> = { preprod: ['preview', 'preprod'], mainnet: ['mainnet'] };

export type BridgeNetworks = {
  cardano: CardanoNetwork;
  midnight: MidnightBridgeNetwork;
  /** "Cardano preprod <-> Midnight preview", for the panels. */
  label: string;
  /** The Cardano address prefix: addr_test or addr. */
  prefix: 'addr_test' | 'addr';
  mainnet: boolean;
};

/** The pair, checked: each a known network, together an allowed pair, mainnet only with `allowMainnet`. Throws otherwise. */
export const bridgeNetworks = (cardano: unknown, midnight: unknown, allowMainnet: boolean): BridgeNetworks => {
  const c = cardanoNetworkOf(cardano, allowMainnet);
  if (!MIDNIGHT_BRIDGE_NETWORKS.includes(midnight as MidnightBridgeNetwork)) {
    throw new Error(`Not a Midnight network for a bridge: ${JSON.stringify(midnight)?.slice(0, 20)} (preview, preprod or mainnet).`);
  }
  const m = midnight as MidnightBridgeNetwork;
  if (m === 'mainnet' && !allowMainnet) throw new Error('This is for Midnight mainnet, which moves real funds: set ALLOW_MAINNET=1 to go on.');
  if (!PAIRS[c].includes(m)) throw new Error(`Cardano ${c} is not bridged to Midnight ${m}: a test network goes with a test network, mainnet with mainnet.`);
  return { cardano: c, midnight: m, label: `Cardano ${c} <-> Midnight ${m}`, prefix: CARDANO_NETWORKS[c].prefix, mainnet: c === 'mainnet' };
};

/** The pair a bridge-config.json names (every config has had both fields since it was first written: preprod, preview). */
export const bridgeNetworksOf = (config: { cardano?: { network?: unknown }; midnight?: { network?: unknown } }, allowMainnet: boolean): BridgeNetworks =>
  bridgeNetworks(config?.cardano?.network, config?.midnight?.network, allowMainnet);

/**
 * The pair for a script that runs on `midnightNetwork` (its MIDNIGHT_NETWORK): the config's, checked, and the same
 * Midnight network as the script's, or an error saying what to set.
 */
export const bridgeNetworksHere = (config: Parameters<typeof bridgeNetworksOf>[0], midnightNetwork: string, allowMainnet: boolean): BridgeNetworks => {
  const n = bridgeNetworksOf(config, allowMainnet);
  if (midnightNetwork !== n.midnight) throw new Error(`This bridge is on ${n.label}: set MIDNIGHT_NETWORK=${n.midnight}.`);
  return n;
};
