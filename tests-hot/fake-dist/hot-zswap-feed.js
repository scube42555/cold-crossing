// Stand-in for dist/hot-zswap-feed.js in the hot page and optical link tests: no indexer. Prints its arguments and the
// environment settings it would read, and writes a small feed of the right kind (or, with FAKE_FEED_KIND, of another
// kind, to test the cold side's check) where the real one writes it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const list = argv[argv.indexOf('--list') + 1];
const out = argv[argv.indexOf('--out') + 1];
console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(argv)}`);
console.log(`ENV COLD_TX_LIST=${process.env.COLD_TX_LIST ?? ''} FEED_FILE=${process.env.FEED_FILE ?? ''}`);
// As the real one: no list yet is an empty list. Ids as the list holds them (64 to 200 hex; Midnight's are 66).
const listed = existsSync(list) ? readFileSync(list, 'utf8').split('\n').filter((l) => /^[0-9a-f]{64,200}$/.test(l.trim())) : [];
console.log(`Listed transactions: ${listed.length}`);
writeFileSync(out, JSON.stringify({ kind: process.env.FAKE_FEED_KIND ?? 'midnight-zswap-feed', network: process.env.MIDNIGHT_NETWORK, txs: listed }), { mode: 0o600 });
console.log(`Wrote ${out}.`);
process.exit(0);
