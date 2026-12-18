// The address book name shown beside a recipient (packages/core/src/recipientname.ts): display only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameNote, takeName } from 'cold-crossing/recipientname.js';

test('--name is taken out of the arguments, so the positional ones are unchanged', () => {
  const argv = ['addr_test1xyz', '--name', 'bob', '1000000'];
  assert.equal(takeName(argv), 'bob');
  assert.deepEqual(argv, ['addr_test1xyz', '1000000']);
  const none = ['addr_test1xyz', '1000000'];
  assert.equal(takeName(none), undefined);
  assert.deepEqual(none, ['addr_test1xyz', '1000000']);
  assert.equal(nameNote('bob'), '  ("bob" in the address book)');
  assert.equal(nameNote(undefined), '');
});

test('only a name the address book could hold is printed', () => {
  for (const bad of ['Bob', '-x', 'a'.repeat(33), 'bob\u001b[2J', 'b ob', '']) assert.throws(() => takeName(['--name', bad]), /address book name/);
  assert.throws(() => takeName(['--name']), /address book name/);
  assert.equal(takeName(['--name', 'savings.2026_x-1']), 'savings.2026_x-1');
});
