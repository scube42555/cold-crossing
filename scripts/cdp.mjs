// A very small DevTools client for the page tests (Node's built-in WebSocket; no test dependency): starts headless
// Chromium with a throwaway profile, opens one tab, records every request and every page error, and gives the helpers
// the tests use. Set CHROMIUM to its path if it is not `chromium`. Used by test-cold-page.mjs; the older page tests
// (hot page, prover lab) keep their own copy.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** `args`: more Chromium switches, for example the fake camera's (fake-camera.mjs). */
export const startBrowser = async ({ args = [] } = {}) => {
  const profile = mkdtempSync(join(tmpdir(), 'page-test-'));
  const chromium = spawn(
    process.env.CHROMIUM ?? 'chromium',
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--disable-gpu', '--no-sandbox', ...args, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const cleanUp = () => {
    chromium.kill();
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      // Chromium may still be writing; the folder is in the system's temporary directory
    }
  };
  process.on('exit', cleanUp);
  const wsUrl = await new Promise((ok, fail) => {
    let seen = '';
    const timer = setTimeout(() => fail(new Error(`Chromium did not start:\n${seen}`)), 20_000);
    chromium.stderr.on('data', (chunk) => {
      seen += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
    chromium.on('error', (e) => fail(new Error(`Could not run Chromium (${e.message}). Set CHROMIUM to its path.`)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error('Could not connect to Chromium.'));
  });
  let nextId = 0;
  const waiting = new Map();
  const requests = [];
  const problems = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id !== undefined) {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) w.fail(new Error(msg.error.message));
      else w.ok(msg.result);
    } else if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    else if (msg.method === 'Runtime.exceptionThrown') problems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') problems.push(`log: ${msg.params.entry.text}`);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      waiting.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  for (const d of ['Network', 'Runtime', 'Log', 'Page', 'DOM']) await cdp(`${d}.enable`);

  const js = (v) => JSON.stringify(v);
  /** Run an expression in the page and return its value. */
  const page = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`In the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  const type = (id, value) =>
    page(`(() => { const e = document.getElementById(${js(id)}); e.value = ${js(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const click = (id) => page(`document.getElementById(${js(id)}).click()`);
  const text = (id) => page(`document.getElementById(${js(id)}).textContent`);
  const visible = (id) => page(`!document.getElementById(${js(id)}).hidden`);
  const locked = (id) => page(`document.getElementById(${js(id)}).classList.contains('locked')`);
  const until = async (expression, what, ms = 60_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await page(expression)) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Timed out waiting for: ${what}`);
  };
  /** An error banner's text, or '' when it is hidden. */
  const banner = async (id) => ((await visible(id)) ? text(id) : '');
  /** Put files into an <input type=file>, as a person choosing them would (fires its change event). */
  const chooseFiles = async (id, files) => {
    const { result } = await cdp('Runtime.evaluate', { expression: `document.getElementById(${js(id)})` });
    await cdp('DOM.setFileInputFiles', { objectId: result.objectId, files });
  };
  const close = () => {
    ws.close();
    cleanUp();
  };
  return { cdp, page, type, click, text, visible, locked, until, banner, chooseFiles, requests, problems, close };
};
