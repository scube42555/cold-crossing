// The bridge's networks for a hot script: from its bridge-config.json (bridgenet.ts), or from --cardano / --midnight
// where there is no config yet (bridge-config, bridge-discover). Prints what to do and exits on a bad or unallowed pair.
import { type BridgeNetworks, bridgeNetworks, bridgeNetworksOf } from './bridgenet.js';

const allowMainnet = (): boolean => process.env.ALLOW_MAINNET === '1';

const orExit = (f: () => BridgeNetworks, what: string): BridgeNetworks => {
  try {
    return f();
  } catch (e) {
    console.error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
};

export const netsOfConfig = (config: Parameters<typeof bridgeNetworksOf>[0], file = 'bridge-config.json'): BridgeNetworks =>
  orExit(() => bridgeNetworksOf(config, allowMainnet()), file);

/** --cardano preprod|mainnet (default preprod) and --midnight (default preview beside preprod, mainnet beside mainnet). */
export const netsOfFlags = (argv: readonly string[] = process.argv): BridgeNetworks => {
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i > 0 ? argv[i + 1] : undefined;
  };
  const cardano = flag('cardano') ?? 'preprod';
  const midnight = flag('midnight') ?? (cardano === 'mainnet' ? 'mainnet' : 'preview');
  return orExit(() => bridgeNetworks(cardano, midnight, allowMainnet()), '--cardano / --midnight');
};
