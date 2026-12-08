// Stand-in for dist/bridge-seal.js in the optical link tests: no crypto. The "seal" is the address's hash, four times.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
if (config.kind !== 'bridge-config' || !/^mn_shield-addr_preview1/.test(args[0])) process.exit(2);
console.log(`SEALED ${createHash('sha256').update(args[0]).digest('hex').repeat(4)}`);
