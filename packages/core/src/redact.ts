// Keeps credentials out of anything printed. The SDK's node connection logs lines such as
//   disconnected from wss://rpc.midnight-preprod.blockfrost.io/?project_id=<token>
// from inside a library, so redaction hooks the output streams instead of trying to wrap each message.
// It replaces `project_id=<anything>` and, if set, the value of each key in SECRET_ENV (Blockfrost's, Demeter's) wherever
// it appears, and the credentials inside each URL setting in URL_ENV (urlSecrets): Demeter's Midnight endpoints take
// their key as the host's first label, `https://<key>.midnight-preprod.midnight-graphql-m1.dmtr.host/…`, which the SDK
// echoes in its connection lines like any URL.
// After redaction, noisy SDK connection lines are collapsed by logfilter.ts.
import { makeLogFilter, type FilterMode } from './logfilter.js';

const PATTERN = /(project_id=)[A-Za-z0-9_.~%-]+/gi;

/** API keys that must never be printed. The Cardano scripts send Demeter's key in a header, never in a URL, but a library
 * could still echo it; the Midnight ones are put into the URL settings below by whoever sets them. */
export const SECRET_ENV = [
  'BLOCKFROST_PROJECT_ID',
  'DEMETER_CARDANO_PREPROD_KEY',
  'DEMETER_CARDANO_MAINNET_KEY',
  'DEMETER_MIDNIGHT_PREPROD_GRAPHQL_KEY',
  'DEMETER_MIDNIGHT_PREPROD_RPC_KEY',
  'DEMETER_MIDNIGHT_MAINNET_GRAPHQL_KEY',
  'DEMETER_MIDNIGHT_MAINNET_RPC_KEY',
] as const;

/** Endpoint settings that may carry a credential (config.ts reads them). */
export const URL_ENV = ['INDEXER_HTTP_URL', 'INDEXER_WS_URL', 'NODE_URL', 'PROOF_SERVER_URL'] as const;

// A host label or path segment this long, with a letter and a digit, is taken for a key: Demeter's are 30-35 characters;
// no label or segment of an endpoint we use is longer than 19 (`midnight-graphql-m1`). Redacting a harmless one only
// makes a line less readable.
const KEYLIKE = /^(?=.*[0-9])(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/;

/** The credentials inside a URL: user and password, every query value, and every key-like host label or path segment. */
export const urlSecrets = (value: string): string[] => {
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    return [];
  }
  const found = [
    u.username,
    u.password,
    ...u.searchParams.values(),
    ...u.hostname.split('.').filter((l) => KEYLIKE.test(l)),
    ...u.pathname.split('/').filter((p) => KEYLIKE.test(p)),
  ];
  // As printed, a URL may show a value encoded or decoded: both.
  const both = found.flatMap((t) => {
    let decoded = t;
    try {
      decoded = decodeURIComponent(t);
    } catch {
      // not valid percent-encoding: keep it as it is
    }
    return [t, decoded, encodeURIComponent(decoded)];
  });
  return [...new Set(both.filter((t) => t !== ''))];
};

const secrets = (): string[] =>
  [
    ...SECRET_ENV.map((n) => process.env[n]?.trim() ?? ''),
    ...URL_ENV.flatMap((n) => urlSecrets(process.env[n] ?? '')),
  ]
    .filter((t) => t.length >= 8)
    .sort((a, b) => b.length - a.length); // the longest first, so a shorter secret inside it cannot leave part of it

export const redact = (text: string): string => {
  let out = text.replace(PATTERN, '$1<redacted>');
  for (const token of secrets()) out = out.split(token).join('<redacted>');
  return out;
};

const detectMode = (): FilterMode => {
  if (process.env.LOG_VERBOSE === '1') return 'verbose';
  const script = process.argv[1] ?? '';
  if (/\/(cold-transfer|cold-deposit|cold-redeem|cold-export-public|probe-cold-era|keygen)(\.js)?$/.test(script)) return 'cold';
  return 'hot';
};

const filterLog = makeLogFilter(detectMode());

const needsProcessing = (text: string): boolean =>
  text.includes('project_id=') ||
  secrets().some((t) => text.includes(t)) ||
  /^(Wallet\.Sync|API-WS)/m.test(text) ||
  text.includes('1000:: Normal Closure');

const processText = (text: string): string => filterLog(redact(text));

const wrap = (stream: NodeJS.WriteStream): void => {
  const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string') {
      chunk = processText(chunk);
    } else if (chunk instanceof Uint8Array) {
      const str = Buffer.from(chunk).toString('utf8');
      if (needsProcessing(str)) chunk = Buffer.from(processText(str));
    }
    return original(chunk, ...rest);
  }) as typeof stream.write;
};

wrap(process.stdout);
wrap(process.stderr);
