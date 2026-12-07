// Stand-in for dist/cold-export-public.js in the optical link tests: no key. Writes a cold-public.json in the folder it
// runs in, for FAKE_COLD_ADDRESS (default: the tests' wallet), and says only whether the secret reached it.
import { writeFileSync } from 'node:fs';

const address = process.env.FAKE_COLD_ADDRESS ?? `mn_addr_preprod1${'q'.repeat(50)}`;
console.log(`Network: ${process.env.MIDNIGHT_NETWORK}`);
console.log(`Cold secret in the environment: ${process.env.COLD_MNEMONIC ? 'yes' : 'no'}`);
if (!process.env.COLD_MNEMONIC) process.exit(2);
writeFileSync('cold-public.json', JSON.stringify({ sdk: 2, network: process.env.MIDNIGHT_NETWORK, address, publicKey: { stand: 'in' } }));
console.log(`Wrote cold-public.json for ${address}`);
process.exit(0);
