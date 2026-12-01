// ONLINE MACHINE, when assembling the cold bundle. Copies the compiled wnight contract and its key files from
// packages/contract/src/managed/wnight/ into a flat folder (default wnight/) under the names the pins use, checking each
// against packages/core/src/wnightpins.ts (through dist/wnightpins.js: run npm run build first), and writes SHA256SUMS.
//   node scripts/copy-wnight.mjs [folder]
// Copy the folder into the bundle next to dist/; on the cold machine `sha256sum -c SHA256SUMS` checks it, and
// cold-deposit and cold-redeem accept the files by hash anyway. All of it is public: code and proving keys, no secret.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WNIGHT_FILES } from './wnight-files.mjs';

const root = join(import.meta.dirname, '..');
const { WNIGHT_PINS } = await import(join(root, 'dist', 'wnightpins.js'));
const managed = join(root, 'packages', 'contract', 'src', 'managed', 'wnight');
const out = process.argv[2] ?? 'wnight';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

mkdirSync(out, { recursive: true });
const sums = [];
for (const [name, rel] of Object.entries(WNIGHT_FILES)) {
  const bytes = readFileSync(join(managed, rel));
  const got = sha256(bytes);
  if (got !== WNIGHT_PINS.files[name]) {
    throw new Error(`${rel} hashes to ${got}, not the pinned ${WNIGHT_PINS.files[name]}. Recompiled? Run node scripts/pin-wnight.mjs, review, commit.`);
  }
  writeFileSync(join(out, name), bytes);
  sums.push(`${got}  ${name}`);
  console.log(`  ${name.padEnd(17)} ${String(bytes.length).padStart(10)} bytes  ok`);
}
writeFileSync(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`Wrote ${out}/ (${sums.length} files and SHA256SUMS) for the ${Object.keys(WNIGHT_PINS.contracts).join(', ')} wnight contract.`);
