// Stand-in for dist/cardano-build.js in the optical link tests: no Demeter. Checks its arguments as the real one does and
// writes a cardano-unsigned file that records them (FAKE_CARDANO_TO, if set, puts another recipient in it, as a hostile
// hot machine would).
import { writeFileSync } from 'node:fs';

const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const [from, to, ada, out] = [flag('from'), flag('to'), flag('ada'), flag('out') ?? 'cardano-unsigned.json'];
console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
if (!/^addr_test1/.test(from ?? '') || !/^addr_test1/.test(to ?? '') || !/^\d+(\.\d{1,6})?$/.test(ada ?? '')) {
  console.error('Usage: node dist/cardano-build.js --from <addr_test1...> --to <addr_test1...> --ada <amount>');
  process.exit(2);
}
const u = { kind: 'cardano-unsigned', version: 1, network: 'preprod', txHex: 'ab'.repeat(40),
  inputs: [], fake: { from, to: process.env.FAKE_CARDANO_TO ?? to, ada } };
writeFileSync(out, JSON.stringify(u, null, 2) + '\n');
console.log(`Wrote ${out}.`);
process.exit(0);
