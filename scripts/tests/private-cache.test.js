import test from 'node:test';
import assert from 'node:assert/strict';
import { seal, open } from '../private-cache.js';

test('private cache uses authenticated encryption with unique nonces', () => {
  const data = Buffer.from('{"name":"synthetic"}');
  const secret = 'fixture-secret';
  const name = 'api-cache.json';
  const encrypted = seal(data, secret, name);
  assert.deepEqual(open(encrypted, secret, name), data);
  assert.notDeepEqual(encrypted, seal(data, secret, name));
  assert.equal(encrypted.includes(data), false);
  assert.throws(() => open(encrypted, 'wrong-secret', name));
  assert.throws(() => open(encrypted, secret, 'sync-cache.json'));
  assert.throws(() => seal(data, '', name));
  const corrupted = Buffer.from(encrypted);
  corrupted[25] ^= 1;
  assert.throws(() => open(corrupted, secret, name));
});
