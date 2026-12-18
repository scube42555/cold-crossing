// Keeps credentials out of anything printed. The SDK's node connection logs lines such as
//   disconnected from wss://rpc.midnight-preprod.blockfrost.io/?project_id=<token>
// from inside a library, so redaction hooks the output streams instead of trying to wrap each message.
// It replaces `project_id=<anything>` and, if set, the value of each key in SECRET_ENV (Blockfrost's, Demeter's) wherever
// it appears.
// After redaction, noisy SDK connection lines are collapsed by logfilter.ts.
import { makeLogFilter, type FilterMode } from './logfilter.js';

const PATTERN = /(project_id=)[A-Za-z0-9_.~%-]+/gi;

/** API keys that must never be printed. Demeter takes its key in a header, never in a URL, but a library could still echo it. */
export const SECRET_ENV = ['BLOCKFROST_PROJECT_ID', 'DEMETER_CARDANO_PREPROD_KEY', 'DEMETER_CARDANO_MAINNET_KEY'] as const;
const secrets = (): string[] => SECRET_ENV.map((n) => process.env[n]?.trim() ?? '').filter((t) => t.length >= 8);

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
