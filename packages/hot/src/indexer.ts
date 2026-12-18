// A plain GraphQL query to the indexer, for the few public facts the wallet SDK does not hand out (the tip block, one
// block's hash). The URL can carry the Blockfrost token: it is never printed (src/redact.ts also scrubs output).

/**
 * POST a GraphQL query to the indexer: its data, or why there is none (for the error message). `why` never holds the
 * URL or a host: only an HTTP status, a timeout, a connection error's code or the indexer's own error message.
 */
export const indexerAsk = async <T>(url: string, query: string, timeoutMs = 30_000): Promise<{ data?: T; why?: string }> => {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { why: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}` };
    const body = (await res.json()) as { data?: T; errors?: { message?: unknown }[] };
    if (body.data != null) return { data: body.data };
    const msg = body.errors?.[0]?.message;
    return { why: typeof msg === 'string' ? `the indexer answered with an error: ${msg.slice(0, 120)}` : 'the indexer answered with no data' };
  } catch (e) {
    return { why: failure(e, timeoutMs) };
  }
};

/** POST a GraphQL query to the indexer; undefined if it can't be reached or answers with an error status. */
export const indexerQuery = async <T>(url: string, query: string, timeoutMs = 30_000): Promise<T | undefined> =>
  (await indexerAsk<T>(url, query, timeoutMs)).data;

// A fetch failure in a few words: the code only (ECONNREFUSED, ENOTFOUND, ...), since Node's message names the host.
const failure = (e: unknown, timeoutMs: number): string => {
  const err = e as { name?: string; cause?: { code?: unknown; name?: string } };
  if (err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError') return `no answer within ${Math.round(timeoutMs / 1000)} s`;
  const code = err?.cause?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) {
    return `could not connect (${code}${code === 'ECONNREFUSED' || code === 'ENOTFOUND' ? ': is the host blocked by DNS, or down?' : ''})`;
  }
  return err?.name === 'SyntaxError' ? 'the indexer answered with something that is not JSON' : 'could not connect';
};
