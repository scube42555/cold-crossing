import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, urlSecrets, URL_ENV } from 'cold-crossing/redact.js';

// Made-up keys in Demeter's shape (lower case and digits, 30-35 characters): never a real one.
const GQL = 'abc123def456ghi789jkl012mno345pqr67';
const RPC = 'zz9yy8xx7ww6vv5uu4tt3ss2rr1qq0pp9';
const withEnv = (vars: Record<string, string | undefined>, f: () => void) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { f(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};
const clear = Object.fromEntries(URL_ENV.map((n) => [n, undefined]));

test('urlSecrets: a key as the first host label, Demeter style', () => {
  assert.deepEqual(urlSecrets(`https://${GQL}.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql`), [GQL]);
  assert.deepEqual(urlSecrets(`wss://${RPC}.midnight-preprod.midnight-rpc-m1.dmtr.host`), [RPC]);
});

test('urlSecrets: user, password, query values and a key-like path segment', () => {
  const s = urlSecrets(`https://user1:p%40ss-word-9@example.org/api/${GQL}/x?key=querySecret123&n=5`);
  for (const t of ['user1', 'p%40ss-word-9', 'p@ss-word-9', GQL, 'querySecret123']) assert.ok(s.includes(t), t);
});

test('urlSecrets: nothing in plain endpoints, and nothing from a bad URL', () => {
  assert.deepEqual(urlSecrets('https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql'), []);
  assert.deepEqual(urlSecrets('http://192.168.42.252:8089/api/v4/graphql'), []);
  assert.deepEqual(urlSecrets('ws://midnight-node:9944'), []);
  assert.deepEqual(urlSecrets('not a url'), []);
  assert.deepEqual(urlSecrets(''), []);
});

test('redact: the key in an indexer or node URL setting is never printed', () => {
  withEnv({ ...clear,
    INDEXER_HTTP_URL: `https://${GQL}.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql`,
    INDEXER_WS_URL: `wss://${GQL}.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws`,
    NODE_URL: `wss://${RPC}.midnight-preprod.midnight-rpc-m1.dmtr.host`,
  }, () => {
    const line = `API-WS: disconnected from wss://${RPC}.midnight-preprod.midnight-rpc-m1.dmtr.host/: 1006; ` +
      `fetch https://${GQL}.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql failed`;
    const out = redact(line);
    assert.ok(!out.includes(GQL) && !out.includes(RPC), out);
    assert.ok(out.includes('<redacted>.midnight-preprod.midnight-rpc-m1.dmtr.host'), out);
  });
});

test('redact: the Midnight Demeter key settings themselves', () => {
  withEnv({ ...clear, DEMETER_MIDNIGHT_PREPROD_GRAPHQL_KEY: GQL, DEMETER_MIDNIGHT_PREPROD_RPC_KEY: RPC }, () => {
    assert.equal(redact(`a ${GQL} b ${RPC} c`), 'a <redacted> b <redacted> c');
  });
});

test('redact: plain text unchanged', () => {
  withEnv(clear, () => {
    assert.equal(redact('Synced in 4 min'), 'Synced in 4 min');
  });
});
