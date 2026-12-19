// The address book name of a recipient, for display only (optical_cold.py passes --name when the address came from, or
// is in, the address book). Pure. The address stays what is checked and signed; the name only helps the person reading
// the summary. Checked against the book's own rule (tools/addresses.py NAME), so nothing but a-z 0-9 . _ - is printed.
export const BOOK_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** `--name <name>` taken out of `argv` (so positional arguments are unchanged); undefined if not given. */
export const takeName = (argv: string[]): string | undefined => {
  const i = argv.indexOf('--name');
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || !BOOK_NAME.test(v)) throw new Error('--name is an address book name: up to 32 of a-z 0-9 . _ - (starting with a letter or digit).');
  argv.splice(i, 2);
  return v;
};

/**
 * The address book's names for the addresses a script may show but is not given (a payout's destination is sealed in
 * the burn and opened by the script): optical_cold.py passes them as BOOK_NAMES, a JSON object of address -> name, for
 * the bridge's Cardano network only. Entries that are not a plain address and a book name are dropped; the variable is
 * removed from the environment once read. Display only, as --name.
 */
export const namesFromEnv = (env: Record<string, string | undefined> = process.env): Map<string, string> => {
  const text = env.BOOK_NAMES;
  delete env.BOOK_NAMES;
  const names = new Map<string, string>();
  if (!text) return names;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return names;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return names;
  for (const [address, name] of Object.entries(parsed as Record<string, unknown>)) {
    if (/^[a-z0-9_]{1,120}$/.test(address) && typeof name === 'string' && BOOK_NAME.test(name)) names.set(address, name);
  }
  return names;
};

/** What follows the address on a summary line. */
export const nameNote = (name: string | undefined): string => (name ? `  ("${name}" in the address book)` : '');
