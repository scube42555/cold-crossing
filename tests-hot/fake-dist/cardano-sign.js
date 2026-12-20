// Stand-in for dist/cardano-sign.js in the optical link tests: no keys. --address prints FAKE_CARDANO_ADDRESS when
// COLD_CARDANO_MNEMONIC is set. Otherwise it reads the stand-in unsigned file and refuses it unless its recipient and
// amount are the --expect-to / --expect-ada ones (and its message the --expect-message, or none), or it is a lock of the --expect-size with the --expect-sealed seal (as
// the real one does); then it shows it, asks for SIGN and writes a witness. FAKE_SIGN_LOG, if set, gets a line per run
// saying which secrets reached it (never their values).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const flag = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
if (process.env.FAKE_SIGN_LOG) {
  // Which secrets reached it (never their values).
  appendFileSync(process.env.FAKE_SIGN_LOG, `cardano=${process.env.COLD_CARDANO_MNEMONIC ? 'yes' : 'no'} cold=${process.env.COLD_MNEMONIC ? 'yes' : 'no'} recipient=${process.env.RECIPIENT_MNEMONIC ? 'yes' : 'no'}\n`);
}
if (!process.env.COLD_CARDANO_MNEMONIC) {
  console.error('COLD_CARDANO_MNEMONIC is not set.');
  process.exit(2);
}
if (args.includes('--address')) {
  console.log(`Cardano address: ${process.env.FAKE_CARDANO_ADDRESS}`);
  process.exit(0);
}
console.log(`ARGS ${JSON.stringify(args)}`);
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, `${JSON.stringify(args)}\n`);  // what the helper passed
const u = JSON.parse(readFileSync(args[0], 'utf8'));
if (u.fake.from !== process.env.FAKE_CARDANO_ADDRESS) {
  console.error('Not signing: an input is not at this wallet\'s address.');
  process.exit(1);
}
if (flag('--expect-lock') && (!u.fake.lock || u.fake.size !== flag('--expect-size') || u.fake.sealed !== flag('--expect-sealed'))) {
  console.error('Not signing: its metadata is not the one asked for (label 8545).');
  process.exit(1);
}
if (flag('--expect-to') && (u.fake.to !== flag('--expect-to') || u.fake.ada !== flag('--expect-ada'))) {
  console.error('Not signing: it does not pay what was asked for.');
  process.exit(1);
}
if (flag('--expect-to') && (u.fake.encrypted ?? null) !== (flag('--expect-encrypted-message') ?? null)) {
  console.error('Not signing: its encrypted message is not the one made here.');
  process.exit(1);
}
if (flag('--expect-to') && (u.fake.message ?? null) !== (flag('--expect-message') ?? null)) {
  console.error(flag('--expect-message') ? 'Not signing: its message is not the one asked for.' : 'Not signing: it carries metadata, and none was asked for.');
  process.exit(1);
}
console.log(u.fake.lock ? `Lock: ${u.fake.size} tUSDM` : `To: ${u.fake.to}  ${u.fake.ada} ADA`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('Check where it sends and how much. Type SIGN to sign: ');
rl.close();
if (answer.trim() !== 'SIGN') {
  console.log('Cancelled. Nothing was signed.');
  process.exit(1);
}
writeFileSync(flag('--out'), JSON.stringify({ kind: 'cardano-witness', version: 1, network: 'preprod', bodyHashHex: 'cd'.repeat(32), witnessHex: 'ef'.repeat(50) }) + '\n');
console.log('Wrote the witness.');
process.exit(0);
