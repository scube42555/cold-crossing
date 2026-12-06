// Stand-in for dist/hot-zswap-feed.js in the optical link tests: no indexer. Writes a small feed of the right kind
// (or, with FAKE_FEED_KIND, of another kind, to test the cold side's check).
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const list = argv[argv.indexOf('--list') + 1];
const out = argv[argv.indexOf('--out') + 1];
console.log(`ARGS ${JSON.stringify(argv)}`);
const listed = readFileSync(list, 'utf8').split('\n').filter((l) => /^[0-9a-f]{64}$/.test(l.trim()));
console.log(`Listed transactions: ${listed.length}`);
writeFileSync(out, JSON.stringify({ kind: process.env.FAKE_FEED_KIND ?? 'midnight-zswap-feed', network: process.env.MIDNIGHT_NETWORK, txs: listed }));
console.log(`Wrote ${out}.`);
process.exit(0);
