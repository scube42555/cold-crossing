// Stand-in for dist/hot-contract-feed.js in the hot page and optical link tests: no indexer. Writes a contract feed of
// the right kind to its default name in the folder it runs in, as the real one does without arguments.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}  cwd ${process.cwd()}`);
// The contract's state: one value per run with FAKE_FEED_STATE (a counter file: every call has landed by the next
// read), always the same with FAKE_FEED_STUCK (a call that never lands).
// FAKE_FEED_FAIL=<counter file>:<n>: the first n runs fail as an indexer blip does.
if (process.env.FAKE_FEED_FAIL) {
  const [file, n] = process.env.FAKE_FEED_FAIL.split(':');
  const tries = existsSync(file) ? Number(readFileSync(file, 'utf8')) + 1 : 1;
  writeFileSync(file, String(tries));
  if (tries <= Number(n)) {
    console.error('Could not read the chain tip from the indexer (HTTP 502 Bad Gateway). Nothing was written.');
    process.exit(1);
  }
}
let contractState = 's0';
const counter = process.env.FAKE_FEED_STATE;
if (counter && !process.env.FAKE_FEED_STUCK) {
  const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
  writeFileSync(counter, String(n));
  contractState = `s${n}`;
}
writeFileSync('cold-contract.feed.json', JSON.stringify({ kind: 'wnight-contract-feed', network: process.env.MIDNIGHT_NETWORK, block: 123, contractState }));
console.log('Wrote cold-contract.feed.json.');
process.exit(0);
