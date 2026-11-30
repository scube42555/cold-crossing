// The one saved wallet state (packages/hot/src/walletstate.ts): names, the three file kinds, the chain check, the move
// from cold-hot's old name. The indexer is a local HTTP stand-in; nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  legacyStateFile,
  loadWalletState,
  parseSavedState,
  saveWalletState,
  stateFileFor,
  type StateRef,
} from 'cold-crossing/walletstate.js';

const ADDR = 'mn_addr_preprod1rwkswmczy5przerxkwn5anxtgjge40a5m6cputamv9styeplzx3q222lwj';
const parts = { shielded: 'S', unshielded: 'U', dust: 'D' };
const quiet = { info: () => undefined, warn: () => undefined };

/** A stand-in indexer: tip at `tip`, and block `height` -> `hashes[height]`. */
const indexer = async (tip: { height: number; hash: string } | null, hashes: Record<number, string>) => {
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const q = (JSON.parse(body) as { query: string }).query;
      const m = /height: (\d+)/.exec(q);
      const block = m ? (hashes[Number(m[1])] ? { hash: hashes[Number(m[1])] } : null) : tip;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: { block } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/api/v4/graphql`, host: `127.0.0.1:${port}`, close: () => server.close() };
};

const fakeWallet = {
  shielded: { serializeState: async () => 'S2' },
  unshielded: { serializeState: async () => 'U2' },
  dust: { serializeState: async () => 'D2' },
} as never;

test('state file names: <network>-<address>.json in the state folder; the old name in the working folder', () => {
  assert.equal(stateFileFor('preprod', ADDR, '.wallet-state'), `.wallet-state/preprod-${ADDR}.json`);
  assert.equal(legacyStateFile(ADDR), `wallet-state-${ADDR}.json`);
});

test('parseSavedState reads all three kinds and refuses anything else', () => {
  assert.deepEqual(parseSavedState(JSON.stringify(parts)), { version: 1, ...parts }); // cold-hot: no version
  assert.deepEqual(parseSavedState(JSON.stringify({ version: 1, ...parts })), { version: 1, ...parts }); // wnight v1
  const chain = { indexer: 'h', height: 5, blockHash: 'ab' };
  assert.deepEqual(parseSavedState(JSON.stringify({ version: 2, chain, ...parts })), { version: 2, chain, ...parts });
  assert.throws(() => parseSavedState(JSON.stringify({ version: 2, ...parts })), /chain stamp/);
  assert.throws(() => parseSavedState(JSON.stringify({ version: 3, ...parts })), /unknown version/);
  assert.throws(() => parseSavedState(JSON.stringify({ shielded: 'S' })), /not a saved wallet state/);
});

test('an old cold-hot file is restored, then a save writes the new stamped file and removes the old one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const ix = await indexer({ height: 100, hash: 'h100' }, { 100: 'h100' });
  try {
    const ref: StateRef = { file: join(dir, '.wallet-state', `preprod-${ADDR}.json`), legacy: [join(dir, `wallet-state-${ADDR}.json`)], indexerHttpUrl: ix.url };
    writeFileSync(ref.legacy[0]!, JSON.stringify(parts));
    const loaded = await loadWalletState(ref, quiet);
    assert.equal(loaded?.from, ref.legacy[0]);
    assert.equal(loaded?.stamped, false);
    assert.deepEqual(loaded?.state, { version: 1, ...parts });

    assert.equal(await saveWalletState(fakeWallet, ref, quiet), true);
    assert.equal(existsSync(ref.legacy[0]!), false);
    const saved = JSON.parse(readFileSync(ref.file, 'utf8'));
    assert.deepEqual(saved, { version: 2, chain: { indexer: ix.host, height: 100, blockHash: 'h100' }, shielded: 'S2', unshielded: 'U2', dust: 'D2' });
    assert.equal(statSync(ref.file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, '.wallet-state')).mode & 0o777, 0o700);

    const again = await loadWalletState(ref, quiet);
    assert.equal(again?.from, ref.file);
    assert.equal(again?.stamped, true);
  } finally {
    ix.close();
  }
});

test('a stamped state is not restored on another indexer or after a chain reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const ix = await indexer({ height: 200, hash: 'h200' }, { 100: 'other' });
  try {
    const file = join(dir, `preprod-${ADDR}.json`);
    const ref: StateRef = { file, legacy: [], indexerHttpUrl: ix.url };
    const warnings: string[] = [];
    const log = { info: () => undefined, warn: (m: string) => warnings.push(m) };

    writeFileSync(file, JSON.stringify({ version: 2, chain: { indexer: ix.host, height: 100, blockHash: 'h100' }, ...parts }));
    assert.equal(await loadWalletState(ref, log), undefined);
    assert.match(warnings.pop()!, /block 100 is other, not h100/);

    writeFileSync(file, JSON.stringify({ version: 2, chain: { indexer: 'elsewhere:1', height: 100, blockHash: 'other' }, ...parts }));
    assert.equal(await loadWalletState(ref, log), undefined);
    assert.match(warnings.pop()!, /synced against elsewhere:1/);
  } finally {
    ix.close();
  }
});

test('no save without a chain stamp: the previous file is kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const ix = await indexer(null, {});
  try {
    const file = join(dir, `preprod-${ADDR}.json`);
    writeFileSync(file, JSON.stringify(parts));
    const ref: StateRef = { file, legacy: [], indexerHttpUrl: ix.url };
    assert.equal(await saveWalletState(fakeWallet, ref, quiet), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), parts);
  } finally {
    ix.close();
  }
});
