import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { validMetaSignature, validRazorpaySignature } from '../src/signature.ts';

const body = Buffer.from('{"event":"payment_link.paid","amount":60000}');
const sign = (secret: string, b: Buffer | string) => createHmac('sha256', secret).update(b).digest('hex');

test('razorpay signature: valid passes, tampered body or wrong secret fails', () => {
  const sig = sign('whsec', body);
  assert.ok(validRazorpaySignature('whsec', body, sig));
  assert.ok(!validRazorpaySignature('whsec', Buffer.from('{"event":"payment_link.paid","amount":1}'), sig));
  assert.ok(!validRazorpaySignature('other', body, sig));
  assert.ok(!validRazorpaySignature('whsec', body, undefined));
  assert.ok(!validRazorpaySignature('whsec', body, 'zz'));
  assert.ok(!validRazorpaySignature('', body, sign('', body)));
});

test('meta signature needs the sha256= prefix and the app secret', () => {
  const sig = sign('appsecret', body);
  assert.ok(validMetaSignature('appsecret', body, `sha256=${sig}`));
  assert.ok(!validMetaSignature('appsecret', body, sig));
  assert.ok(!validMetaSignature('appsecret', Buffer.concat([body, Buffer.from(' ')]), `sha256=${sig}`));
  assert.ok(!validMetaSignature('nope', body, `sha256=${sig}`));
});
