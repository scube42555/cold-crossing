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

/** What follows the address on a summary line. */
export const nameNote = (name: string | undefined): string => (name ? `  ("${name}" in the address book)` : '');
