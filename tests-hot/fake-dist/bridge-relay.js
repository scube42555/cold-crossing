// Stand-in for dist/bridge-relay.js in the hot page tests: no Demeter, no indexer. Prints its arguments and whether the
// hot share's phrase reached it (never the value), and writes small files where the real one writes the relay's output.
import { writeFileSync } from 'node:fs';

console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
console.log(`Hot share in the environment: ${process.env.BRIDGE_HOT_MNEMONIC ? 'yes' : 'no'}`);
writeFileSync('bridge-pending.json', '{"kind":"bridge-pending","stand-in":true}\n');
writeFileSync('bridge-payout-input.json', '{"kind":"bridge-payout-input","stand-in":true}\n');
writeFileSync('cold-contract.feed.json', '{"kind":"wnight-contract-feed","stand-in":true}\n');
console.log('Wrote bridge-pending.json, bridge-payout-input.json, cold-contract.feed.json.');
process.exit(0);
