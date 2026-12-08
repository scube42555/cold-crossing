// ONLINE MACHINE, when assembling the cold bundle. Copies the compiled bridge contract and its key files from
// packages/contract/src/managed/bridge/ into a flat folder (default bridge/) under the names the pins use, checking each
// against packages/core/src/bridgepins.ts (through dist/bridgepins.js: run npm run build first), and writes SHA256SUMS.
//   node scripts/copy-bridge.mjs [folder]
// Copy the folder into the bundle next to dist/; on the cold machine `sha256sum -c SHA256SUMS` checks it, and
// bridge-mint accepts the files by hash anyway. All of it is public: code and proving keys, no secret.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIDGE_FILES } from './bridge-files.mjs';

const root = join(import.meta.dirname, '..');
const { BRIDGE_PINS } = await import(join(root, 'dist', 'bridgepins.js'));
const managed = join(root, 'packages', 'contract', 'src', 'managed', 'bridge');
const out = process.argv[2] ?? 'bridge';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

mkdirSync(out, { recursive: true });
const sums = [];
for (const [name, rel] of Object.entries(BRIDGE_FILES)) {
  const bytes = readFileSync(join(managed, rel));
  const got = sha256(bytes);
  if (got !== BRIDGE_PINS.files[name]) {
    throw new Error(`${rel} hashes to ${got}, not the pinned ${BRIDGE_PINS.files[name]}. Recompiled? Run node scripts/pin-bridge.mjs, review, commit.`);
  }
  writeFileSync(join(out, name), bytes);
  sums.push(`${got}  ${name}`);
  console.log(`  ${name.padEnd(17)} ${String(bytes.length).padStart(10)} bytes  ok`);
}
writeFileSync(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
const pinned = Object.entries(BRIDGE_PINS.bridges).map(([net, b]) => `${net} bridge(s) ${Object.keys(b).join(', ')}`).join('; ');
console.log(`Wrote ${out}/ (${sums.length} files and SHA256SUMS), shared by every bridge contract pinned (${pinned}).`);
