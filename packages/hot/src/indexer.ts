// A plain GraphQL query to the indexer, for the few public facts the wallet SDK does not hand out (the tip block, one
// block's hash). The URL can carry the Blockfrost token: it is never printed (src/redact.ts also scrubs output).

/** POST a GraphQL query to the indexer; undefined if it can't be reached or answers with an error status. */
export const indexerQuery = async <T>(url: string, query: string, timeoutMs = 30_000): Promise<T | undefined> => {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? ((await res.json()) as { data?: T }).data : undefined;
  } catch {
    return undefined;
  }
};
