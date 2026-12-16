// Shared by the stand-ins for the bridge's cold scripts in the optical link tests: no keys, no proofs. Logs which
// secrets reached the script (FAKE_SIGN_LOG; never their values), checks the network and that every file named by a
// flag is there and of its kind, asks the script's word, and writes its output.
import { appendFileSync, readFileSync, readSync, writeFileSync } from 'node:fs';

export const args = process.argv.slice(2);
export const flag = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);

// One line from stdin, a byte at a time: the rest stays for the next script (settle runs several on one stream; readline
// would read ahead and swallow their answers).
export const readLine = () => {
  const b = Buffer.alloc(1);
  let line = '';
  for (;;) {
    let n;
    try {
      n = readSync(0, b, 0, 1, null);
    } catch (e) {
      if (e.code === 'EAGAIN') continue;
      throw e;
    }
    if (n === 0 || b[0] === 10) return line;
    line += b.toString('latin1');
  }
};

export const log = (name) => {
  if (process.env.FAKE_SIGN_LOG) {
    appendFileSync(process.env.FAKE_SIGN_LOG, `${name} operator=${process.env.BRIDGE_OPERATOR_MNEMONIC ? 'yes' : 'no'} cold=${process.env.COLD_MNEMONIC ? 'yes' : 'no'} cardano=${process.env.COLD_CARDANO_MNEMONIC ? 'yes' : 'no'} network=${process.env.MIDNIGHT_NETWORK}${flag('--lock') ? ` lock=${flag('--lock')}` : ''}${flag('--burn') ? ` burn=${flag('--burn')}` : ''}\n`);
  }
};

export const checkKinds = (kinds) => {
  for (const [f, kind] of Object.entries(kinds)) {
    const v = JSON.parse(readFileSync(flag(f), 'utf8'));
    if (v.kind !== kind) {
      console.error(`${f}: not a ${kind} file.`);
      process.exit(1);
    }
  }
};

export const step = async ({ name, secret, kinds, word, question, write }) => {
  log(name);
  console.log(`ARGS ${JSON.stringify(args)}`);
  if (process.env.MIDNIGHT_NETWORK !== 'preview') {
    console.error('The bridge is on Midnight Preview: set MIDNIGHT_NETWORK=preview.');
    process.exit(1);
  }
  if (!process.env[secret]) {
    console.error(`${secret} is not set.`);
    process.exit(2);
  }
  checkKinds(kinds);
  process.stdout.write(`${question} Type ${word} to continue: `);
  const answer = readLine();
  console.log('');
  if (answer.trim() !== word) {
    console.log('Cancelled.');
    process.exit(1);
  }
  writeFileSync(flag('--out'), write());
  console.log(`Wrote ${flag('--out')}.`);
  process.exit(0);
};
