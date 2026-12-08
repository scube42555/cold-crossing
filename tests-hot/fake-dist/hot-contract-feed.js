// Stand-in for dist/hot-contract-feed.js in the hot page and optical link tests: no indexer. Writes a contract feed of
// the right kind to its default name in the folder it runs in, as the real one does without arguments.
import { writeFileSync } from 'node:fs';

console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}  cwd ${process.cwd()}`);
writeFileSync('cold-contract.feed.json', JSON.stringify({ kind: 'wnight-contract-feed', network: process.env.MIDNIGHT_NETWORK, block: 123 }));
console.log('Wrote cold-contract.feed.json.');
process.exit(0);
