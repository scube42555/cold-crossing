// Stand-in for dist/cardano-build.js in the optical link tests: no Demeter. Checks its arguments as the real one does and
// writes a cardano-unsigned file that records them (FAKE_CARDANO_TO, if set, puts another recipient in it, and
// FAKE_CARDANO_MESSAGE another message, as a hostile hot machine would).
import { writeFileSync } from 'node:fs';

const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const [from, to, ada, out] = [flag('from'), flag('to'), flag('ada'), flag('out') ?? 'cardano-unsigned.json'];
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
if (!/^addr(_test)?1/.test(from ?? '') || !/^(addr(_test)?1|[1-9A-HJ-NP-Za-km-z]{40,200}$)/.test(to ?? '') || !/^\d+(\.\d{1,6})?$/.test(ada ?? '')) {
  console.error('Usage: node dist/cardano-build.js --from <addr...> --to <addr... or Byron Base58> --ada <amount>');
  process.exit(2);
}
const u = { kind: 'cardano-unsigned', version: 1, network: 'preprod', txHex: 'ab'.repeat(40),
  inputs: [], fake: { from, to: process.env.FAKE_CARDANO_TO ?? to, ada, message: process.env.FAKE_CARDANO_MESSAGE ?? flag('message'), encrypted: flag('encrypted-message') } };
writeFileSync(out, JSON.stringify(u, null, 2) + '\n');
console.log(`Wrote ${out}.`);
process.exit(0);
