import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, makeSessionToken, validSessionToken, SESSION_MS } from '../src/auth.ts';

test('password hash verifies only the right password', () => {
  const h = hashPassword('correct horse battery');
  assert.ok(verifyPassword('correct horse battery', h));
  assert.ok(!verifyPassword('wrong', h));
  assert.ok(!verifyPassword('x', 'plain-text'));
});

test('session token: valid, expired, tampered, other secret', () => {
  const secret = 's'.repeat(32);
  const t = makeSessionToken(secret, 1000);
  assert.ok(validSessionToken(secret, t, 2000));
  assert.ok(!validSessionToken(secret, t, 1000 + SESSION_MS + 1));
  assert.ok(!validSessionToken('x'.repeat(32), t, 2000));
  const [exp, mac] = t.split('.');
  assert.ok(!validSessionToken(secret, `${Number(exp) + 1}.${mac}`, 2000));
  assert.ok(!validSessionToken(secret, undefined));
});
