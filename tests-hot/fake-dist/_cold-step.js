// Shared by the stand-ins for the bridge's cold scripts in the optical link tests: no keys, no proofs. Logs which
// secrets reached the script (FAKE_SIGN_LOG; never their values), checks the network and that every file named by a
// flag is there and of its kind, asks the script's word, and writes its output.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

export const args = process.argv.slice(2);
export const flag = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);

export const step = async ({ name, secret, kinds, word, question, write }) => {
  if (process.env.FAKE_SIGN_LOG) {
    appendFileSync(process.env.FAKE_SIGN_LOG, `${name} operator=${process.env.BRIDGE_OPERATOR_MNEMONIC ? 'yes' : 'no'} cold=${process.env.COLD_MNEMONIC ? 'yes' : 'no'} cardano=${process.env.COLD_CARDANO_MNEMONIC ? 'yes' : 'no'} network=${process.env.MIDNIGHT_NETWORK}\n`);
  }
  console.log(`ARGS ${JSON.stringify(args)}`);
  if (process.env.MIDNIGHT_NETWORK !== 'preview') {
    console.error('The bridge is on Midnight Preview: set MIDNIGHT_NETWORK=preview.');
    process.exit(1);
  }
  if (!process.env[secret]) {
    console.error(`${secret} is not set.`);
    process.exit(2);
  }
  for (const [f, kind] of Object.entries(kinds)) {
    const v = JSON.parse(readFileSync(flag(f), 'utf8'));
    if (v.kind !== kind) {
      console.error(`${f}: not a ${kind} file.`);
      process.exit(1);
    }
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} Type ${word} to continue: `);
  rl.close();
  if (answer.trim() !== word) {
    console.log('Cancelled.');
    process.exit(1);
  }
  writeFileSync(flag('--out'), write());
  console.log(`Wrote ${flag('--out')}.`);
  process.exit(0);
};
