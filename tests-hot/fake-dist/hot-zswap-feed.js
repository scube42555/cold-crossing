// Stand-in for dist/hot-zswap-feed.js in the hot page tests: no indexer. Prints its arguments and the environment
// settings it would read, and writes a small file where the real one writes the feed.
import { writeFileSync } from 'node:fs';

console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
console.log(`ENV COLD_TX_LIST=${process.env.COLD_TX_LIST ?? ''} FEED_FILE=${process.env.FEED_FILE ?? ''}`);
const out = process.argv[process.argv.indexOf('--out') + 1];
writeFileSync(out, '{"kind":"midnight-zswap-feed","stand-in":true}\n', { mode: 0o600 });
console.log(`Wrote ${out}.`);
process.exit(0);
