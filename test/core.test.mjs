import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseKey } from '../lib/core.mjs';

test('parses a full worker URL', () => {
  assert.deepEqual(parseKey('https://kogaion.xyz/mcp/k/hilt_wk_abcdefghijklmnop'), { server: 'https://kogaion.xyz', key: 'hilt_wk_abcdefghijklmnop' });
});
test('accepts a bare key', () => {
  assert.equal(parseKey('hilt_wk_abcdefghijklmnop').key, 'hilt_wk_abcdefghijklmnop');
});
test('refuses junk', () => {
  assert.throws(() => parseKey('hello'));
});
