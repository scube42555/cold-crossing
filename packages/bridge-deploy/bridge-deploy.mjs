#!/usr/bin/env node
// Runs src/bridge-deploy.ts in the folder you are in (the bridge's folder), with this package's TypeScript settings:
//   node <cold-crossing>/packages/bridge-deploy/bridge-deploy.mjs [bridge-config.json]
// (npm run from another folder would run it in the package's own folder instead.) Build the repo first: npm run build.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

// The Midnight network is the config's own, unless MIDNIGHT_NETWORK is set (then the script checks that they agree).
// It must be in the environment before the script loads, since the endpoints are read at import time.
const env = { ...process.env };
if (!env.MIDNIGHT_NETWORK?.trim()) {
  try {
    const config = JSON.parse(readFileSync(resolve(process.argv[2] ?? 'bridge-config.json'), 'utf8'));
    if (typeof config?.midnight?.network === 'string') env.MIDNIGHT_NETWORK = config.midnight.network;
  } catch {
    // A missing or broken config: the script itself says what is wrong.
  }
}
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const r = spawnSync(process.execPath, [tsx, '--tsconfig', here('./tsconfig.json'), here('./src/bridge-deploy.ts'), ...process.argv.slice(2)], { stdio: 'inherit', env });
process.exit(r.status ?? 1);
