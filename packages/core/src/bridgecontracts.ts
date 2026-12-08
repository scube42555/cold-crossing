// Which deployed bridge contract a bridge number stands for (core/bridgepins.ts, generated). Every bridge runs the same
// compiled contract, so the file pins are shared; only the address differs. The cold scripts take the bridge number
// from bridge-config.json (untrusted: it crossed from the hot machine) and accept only the contract pinned for it; a
// wrong number then also fails the operator check (the phrase's commitment for that number is not the contract's).
import { BRIDGE_PINS } from './bridgepins.js';
import { checkBridgeIndex } from './bridgeops.js';

/** The pins for bridge `index` on `network`, in the shape the contract-feed and key-file checks take (one contract). */
export const bridgePinsFor = (network: string, index: number) => {
  const address = BRIDGE_PINS.bridges[network]?.[String(checkBridgeIndex(index))];
  if (!address) throw new Error(`No bridge ${index} is pinned for ${network}: deploy it, run npm run pin:bridge with its bridge-config.json, rebuild.`);
  return { name: BRIDGE_PINS.name, compiler: BRIDGE_PINS.compiler, circuits: BRIDGE_PINS.circuits, files: BRIDGE_PINS.files, contracts: { [network]: address } as Record<string, string> };
};

/** The bridge number `address` is pinned as on `network`, or undefined if it is no pinned bridge. */
export const pinnedBridgeIndex = (network: string, address: string): number | undefined => {
  const found = Object.entries(BRIDGE_PINS.bridges[network] ?? {}).find(([, a]) => a === address);
  return found ? Number(found[0]) : undefined;
};
