// Builds dist/cold-shielded-page.html: the cold machine's shielded flows in a browser (send shielded, wrap NIGHT into
// wNIGHT, redeem wNIGHT), the work of cold-shielded-transfer, cold-deposit and cold-redeem. One self-contained page with
// the ledger 9, zkir v2, zkir v3 and onchain-runtime v4 WebAssembly modules, compact-runtime and the pinned wnight
// contract inlined. It loads nothing and can reach nothing (connect-src 'none'); key files are picked by the person and
// accepted by SHA-256 only (the SDK's pins for zswap, core/wnightpins.ts for wnight, both inlined here).
//
// Separate from build-cold-page.mjs on purpose (owner's choice, phase 6): dist/cold-page.html, the unshielded transfer
// page tested on Tails, stays byte for byte the same.
//
// The page is an ES module: compact-runtime calls into its WebAssembly module while it loads, so each module is started
// with a top-level await before the code that imports it runs. Needs `npm run build` first (dist/wnightpins.js).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { entry, packagesSrc } from './packages-src.mjs';
import { shieldedPins, pinsSource, zkirDir } from './prover-lab-pins.mjs';

const root = join(import.meta.dirname, '..');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const version = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

const findPackageDir = (name, from = dirname(fileURLToPath(import.meta.resolve('@midnightntwrk/wallet-sdk')))) => {
  let dir = from;
  for (;;) {
    const candidate = join(dir, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Could not find ${name}. Run npm ci first.`);
    dir = parent;
  }
};
const ledgerDir = findPackageDir('@midnightntwrk/ledger-v9');
const runtimeDir = findPackageDir('@midnight-ntwrk/compact-runtime', root);
const onchainDir = findPackageDir('@midnightntwrk/onchain-runtime-v4', runtimeDir);
const zkir3Dir = findPackageDir('@midnightntwrk/zkir-v3', root);

/**
 * A module that starts a wasm-bindgen module from inlined bytes (no fetch) with a top-level await, then re-exports its
 * glue: importing it gives the package's API, ready to use. The binary's imports are read from the binary itself, so an
 * upgrade that changes them fails here and not in the browser.
 */
const startedModule = (dir, glueFile, wasmFile) => {
  const glue = join(dir, glueFile);
  const wasmPath = join(dir, wasmFile);
  const GLUE_MODULE = `./${glueFile}`;
  const bytes = readFileSync(wasmPath);
  const wanted = [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map((i) => i.module))];
  const snippetFiles = new Map();
  const snippetsRoot = join(dir, 'snippets');
  if (existsSync(snippetsRoot)) {
    for (const d of readdirSync(snippetsRoot)) for (const f of readdirSync(join(snippetsRoot, d))) snippetFiles.set(`./snippets/${d}/${f}`, join(snippetsRoot, d, f));
  }
  for (const name of wanted) {
    if (name !== GLUE_MODULE && !snippetFiles.has(name)) throw new Error(`${wasmFile} imports "${name}", which this build does not know how to provide.`);
  }
  const source = [
    `import * as glue from ${JSON.stringify(glue)};`,
    `import wasmBytes from ${JSON.stringify(wasmPath)};`,
    `const imports = { ${JSON.stringify(GLUE_MODULE)}: glue };`,
    ...wanted
      .filter((n) => n !== GLUE_MODULE)
      .map((n, i) => `import * as snippet${i} from ${JSON.stringify(snippetFiles.get(n))}; imports[${JSON.stringify(n)}] = snippet${i};`),
    'const { instance } = await WebAssembly.instantiate(wasmBytes, imports);',
    'glue.__wbg_set_wasm(instance.exports);',
    'instance.exports.__wbindgen_start?.();',
    `export * from ${JSON.stringify(glue)};`,
    'export const __memory = () => instance.exports.memory;',
  ].join('\n');
  return { source, dir, glue, bytes };
};

const modules = {
  'virtual:started-ledger-v9': startedModule(ledgerDir, 'midnight_ledger_wasm_v9_bg.js', 'midnight_ledger_wasm_v9_bg.wasm'),
  'virtual:started-zkir-v2': startedModule(zkirDir, 'midnight_zkir_wasm_bg.js', 'midnight_zkir_wasm_bg.wasm'),
  'virtual:started-zkir-v3': startedModule(zkir3Dir, 'midnight_zkir_wasm_bg.js', 'midnight_zkir_wasm_bg.wasm'),
  // compact-runtime imports the onchain runtime by its package name.
  '@midnightntwrk/onchain-runtime-v4': startedModule(onchainDir, 'midnight_onchain_runtime_wasm_bg.js', 'midnight_onchain_runtime_wasm_bg.wasm'),
};

// The wnight contract, inlined only if it is the pinned one: the same file copy-wnight puts in the bundle's wnight/.
const { WNIGHT_PINS } = await import(pathToFileURL(join(root, 'dist', 'wnightpins.js')).href);
const contractPath = join(root, 'packages', 'contract', 'src', 'managed', 'wnight', 'contract', 'index.js');
if (!existsSync(contractPath)) throw new Error('The compiled wnight contract is missing (packages/contract/src/managed/wnight). Run npm run contract:compile.');
const contractHash = sha256(readFileSync(contractPath));
if (contractHash !== WNIGHT_PINS.files['contract.js']) {
  throw new Error(`The compiled wnight contract hashes to ${contractHash}, not the pinned ${WNIGHT_PINS.files['contract.js']}. Recompiled? Run npm run pin:wnight, review, commit.`);
}

const inlinePlugin = {
  name: 'cold-shielded-inline',
  setup(b) {
    const names = Object.keys(modules).map((n) => n.replace(/[/:.-]/g, (c) => `\\${c}`));
    b.onResolve({ filter: new RegExp(`^(${names.join('|')})$`) }, (a) => ({ path: a.path, namespace: 'started' }));
    b.onLoad({ filter: /.*/, namespace: 'started' }, (a) => ({ contents: modules[a.path].source, resolveDir: modules[a.path].dir, loader: 'js' }));
    // The ledger's snippets import the package's own entry as "#self"; in the page that is its glue.
    b.onResolve({ filter: /^#self$/ }, () => ({ path: modules['virtual:started-ledger-v9'].glue }));
    b.onResolve({ filter: /^virtual:wnight-contract$/ }, () => ({ path: contractPath }));
    // compact-runtime is resolved from the root, where the contract and the page code both find it.
    b.onResolve({ filter: /^@midnight-ntwrk\/compact-runtime$/ }, () => ({ path: join(runtimeDir, 'dist', 'index.js') }));
  },
};

const result = await build({
  entryPoints: [entry('cold', 'shieldedpage/ui.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  loader: { '.wasm': 'binary' },
  plugins: [packagesSrc, inlinePlugin],
  // compact-runtime's hex helpers use Node's Buffer: a hex-only stand-in (shieldedpage/buffer-shim.ts).
  inject: [entry('cold', 'shieldedpage/buffer-shim.ts')],
  define: {
    __ZSWAP_PINS__: JSON.stringify(shieldedPins),
    __ZSWAP_PINS_SOURCE__: JSON.stringify(pinsSource),
  },
  minify: false,
  legalComments: 'inline',
  charset: 'ascii',
  write: false,
  metafile: true,
  logLevel: 'warning',
});
const bundle = result.outputFiles[0].text;
if (/<\/script/i.test(bundle)) throw new Error('The bundle contains a script end tag; cannot inline it.');
if (bundle.includes('<!--')) throw new Error('The bundle contains "<!--"; cannot inline it safely.');
if (/\bimport\s*\(/.test(bundle.replace(/\/\/.*$/gm, ''))) throw new Error('The bundle still contains a dynamic import; the page must load nothing.');

const template = readFileSync(join(root, 'cold-shielded-page', 'cold-shielded-page.template.html'), 'utf8');
if (template.split('/*BUNDLE*/').length !== 2) throw new Error('Template marker /*BUNDLE*/ must appear exactly once.');
const page = template.replace('/*BUNDLE*/', () => bundle);
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'cold-shielded-page.html'), page);

const packages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules\/)/.exec(input);
  if (m) packages.add(m[1]);
}
const out = Buffer.from(page);
const sizes = Object.entries(modules).map(([n, m]) => `${n.replace('virtual:started-', '')} ${version(m.dir)} ${m.bytes.length} B`).join('; ');
console.log(`Wrote dist/cold-shielded-page.html (${out.length} bytes; WebAssembly: ${sizes})`);
console.log(`Inlined: compact-runtime ${version(runtimeDir)}, wnight contract ${contractHash.slice(0, 16)}... (pinned)`);
console.log(`Key pins: ${pinsSource}; wnight ${WNIGHT_PINS.compiler} for ${Object.keys(WNIGHT_PINS.contracts).join(', ')}`);
console.log(`Packages inlined: ${[...packages].sort().join(', ')}`);
console.log(`sha256 ${sha256(out)}`);
