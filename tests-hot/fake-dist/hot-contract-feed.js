// Stand-in for dist/hot-contract-feed.js in the hot page tests: no indexer. Prints its arguments and writes a small
// file where the real one writes the feed.
import { writeFileSync } from 'node:fs';

console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
writeFileSync('cold-contract.feed.json', '{"kind":"wnight-contract-feed","stand-in":true}\n');
console.log('Wrote cold-contract.feed.json.');
process.exit(0);
