// Hot: put the cold machine's signature on the transfer and submit it to Cardano (BRIDGE-DESIGN.md phase B2): to
// the network the unsigned file names (mainnet only with ALLOW_MAINNET=1).
//   node dist/cardano-submit.js [cardano-unsigned.json] [cardano-witness.json]
// Checks the signature is for this transaction and covers its inputs, shows the transfer, waits for a typed SUBMIT,
// submits through Demeter and waits for the transaction to appear on chain.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { type CardanoUnsigned, type CardanoWitness, CARDANO_NETWORKS, assembleTransfer, cardanoNetworkOf, describeUnsigned } from './cardano.js';
import { demeter } from './demeter.js';
import { localStamp } from './timefmt.js';

const unsignedFile = process.argv[2] ?? 'cardano-unsigned.json';
const witnessFile = process.argv[3] ?? 'cardano-witness.json';
const u = JSON.parse(readFileSync(unsignedFile, 'utf8')) as CardanoUnsigned;
const w = JSON.parse(readFileSync(witnessFile, 'utf8')) as CardanoWitness;
let network: ReturnType<typeof cardanoNetworkOf>;
try {
  network = cardanoNetworkOf(u.network, process.env.ALLOW_MAINNET === '1');
} catch (e) {
  console.error(`${unsignedFile}: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
const { signedHex, txHashHex } = assembleTransfer(CSL, u, [w]);
console.log(`Transaction ${txHashHex} (signed by the cold machine; the signature verifies and covers every input):`);
for (const l of describeUnsigned(CSL, u)) console.log(l);
const d = demeter(network);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(`Submit to ${CARDANO_NETWORKS[network].label} through Demeter (${d.host})? Type SUBMIT: `);
rl.close();
if (answer.trim() !== 'SUBMIT') {
  console.log('Cancelled. Nothing was submitted.');
  process.exit(1);
}
const id = await d.submit(Buffer.from(signedHex, 'hex'));
console.log(`Submitted ${id}.`);
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 10_000));
  const seen = await d.get<{ block_height: number; slot: number; block_time: number } | null>(`/txs/${id}`, { notFound: null });
  if (seen) {
    console.log(`On chain: block ${seen.block_height}, slot ${seen.slot}, ${localStamp(new Date(seen.block_time * 1000))}.`);
    process.exit(0);
  }
}
console.log('Not seen on chain within 10 minutes. It may still land before it expires; check with cardano-balance.');
