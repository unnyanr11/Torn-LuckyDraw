import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptTornKey, encryptTornKey } from './lucky-draw-credentials.mjs';

const secret = '0123456789abcdef'.repeat(4);
const apiKey = 'AbCd1234EfGh5678';

test('Torn credentials are encrypted and can be decrypted only with the correct secret', () => {
  const encrypted = encryptTornKey(apiKey, secret);
  assert.notEqual(encrypted, apiKey);
  assert.equal(decryptTornKey(encrypted, secret), apiKey);
  assert.throws(() => decryptTornKey(encrypted, 'f'.repeat(64)));
  assert.throws(() => decryptTornKey(encrypted.slice(0, -2) + 'aa', secret));
});

test('credential encryption rejects invalid keys and weak secrets', () => {
  assert.throws(() => encryptTornKey('not-a-key', secret), /valid Torn API key/);
  assert.throws(() => encryptTornKey(apiKey, 'short'), /64 hexadecimal/);
  assert.throws(() => decryptTornKey('v2.invalid.invalid.invalid', secret), /unsupported format/);
});
