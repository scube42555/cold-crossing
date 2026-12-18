// Cold: seal a lock's destination to the bridge operator (OPTICAL-DESIGN.md, G6 `lock`). Offline; no secret involved.
//   node dist/bridge-seal.js <Midnight shielded address of the bridge's network> [--config bridge-config.json]
// Prints SEALED <hex>: the 128 bytes a bridge lock carries (label 8545), sealed with the operator's public key from this
// machine's own bridge-config.json. The hot machine builds the lock with it (bridge-lock --sealed), and cardano-sign
// --expect-sealed refuses a lock that carries anything else: so the hot machine cannot send the mint elsewhere.
import { readFileSync } from 'node:fs';
import { MidnightBech32m, ShieldedAddress } from '@midnightntwrk/wallet-sdk/address-format';
import { destinationPayload, sealToOperator } from './bridgeops.js';
import { bridgeNetworksOf } from './bridgenet.js';

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configFile = ci >= 0 ? args[ci + 1] : 'bridge-config.json';
const to = args.find((a, i) => !a.startsWith('--') && (ci < 0 || i !== ci + 1));
if (!to || !configFile) {
  console.error('Usage: node dist/bridge-seal.js <Midnight shielded address (mn_shield-addr...)> [--config bridge-config.json]');
  process.exit(2);
}
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const key = String(config?.operator?.encryptionPublicKeyHex ?? '');
if (config?.kind !== 'bridge-config' || !/^[0-9a-f]{64}$/.test(key)) {
  console.error(`${configFile} is not a bridge-config file with the operator's encryption key.`);
  process.exit(2);
}
let midnight = 'preview';
try {
  midnight = bridgeNetworksOf(config, process.env.ALLOW_MAINNET === '1').midnight;
} catch (e) {
  console.error(`${configFile}: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
let payload: Uint8Array;
try {
  const addr = ShieldedAddress.codec.decode(midnight, MidnightBech32m.parse(to.trim()));
  payload = destinationPayload(Buffer.from(addr.coinPublicKey.data).toString('hex'), Buffer.from(addr.encryptionPublicKey.data).toString('hex'));
} catch (e) {
  console.error(`Not a Midnight ${midnight} shielded address: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
console.log(`SEALED ${Buffer.from(sealToOperator(Uint8Array.from(Buffer.from(key, 'hex')), payload)).toString('hex')}`);
