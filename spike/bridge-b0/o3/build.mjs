// Bundles page.mjs into one offline HTML file (work/o3-page.html) with CSL's WASM inlined, using the same approach as
// scripts/build-cold-page.mjs (startedModule): instantiate from embedded bytes, no fetch, and a CSP that allows nothing.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const here = import.meta.dirname;
const require = createRequire(import.meta.url);
const dir = dirname(require.resolve('@emurgo/cardano-serialization-lib-browser/package.json'));
const glue = join(dir, 'cardano_serialization_lib_bg.js');
const wasmPath = join(dir, 'cardano_serialization_lib_bg.wasm');
const wanted = [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(wasmPath))).map((i) => i.module))];
if (wanted.some((n) => n !== './cardano_serialization_lib_bg.js')) throw new Error(`unexpected wasm imports: ${wanted}`);
const source = [
  `import * as glue from ${JSON.stringify(glue)};`,
  `import wasmBytes from ${JSON.stringify(wasmPath)};`,
  `const { instance } = await WebAssembly.instantiate(wasmBytes, { './cardano_serialization_lib_bg.js': glue });`,
  'glue.__wbg_set_wasm(instance.exports);',
  'instance.exports.__wbindgen_start?.();',
  `export * from ${JSON.stringify(glue)};`,
].join('\n');

const result = await build({
  entryPoints: [join(here, 'page.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  loader: { '.wasm': 'binary' },
  nodePaths: [join(here, '..', '..', '..', 'node_modules')],
  plugins: [{
    name: 'started-csl',
    setup(b) {
      b.onResolve({ filter: /^virtual:started-csl$/ }, (a) => ({ path: a.path, namespace: 'started' }));
      b.onLoad({ filter: /.*/, namespace: 'started' }, () => ({ contents: source, resolveDir: dir, loader: 'js' }));
    },
  }],
  write: false,
  charset: 'ascii',
  logLevel: 'warning',
});
const js = result.outputFiles[0].text;
if (/<\/script/i.test(js)) throw new Error('bundle contains a script end tag');
const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'">
<title>O3 spike</title></head><body><p id="status">loading</p><p>Load work/unsigned.json to decode and sign it: <input id="file" type="file" accept=".json"></p><pre id="out"></pre>
<script type="module">${js}</script></body></html>`;
mkdirSync(join(here, 'work'), { recursive: true });
writeFileSync(join(here, 'work', 'o3-page.html'), html);
console.log(`ok - page built: ${(html.length / 1e6).toFixed(2)} MB (CSL wasm ${(readFileSync(wasmPath).length / 1e6).toFixed(2)} MB of it, as bytes in the script)`);
