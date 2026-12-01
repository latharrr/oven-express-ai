import { createHmac, timingSafeEqual } from 'node:crypto';

// HMAC-SHA256 over the raw body, compared in constant time.
export function validHmac(secret: string, rawBody: Buffer | string, signatureHex: string | undefined): boolean {
  if (!secret || !signatureHex || !/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signatureHex, 'hex'));
}

// Meta sends "X-Hub-Signature-256: sha256=<hex>" signed with the app secret.
export const validMetaSignature = (appSecret: string, rawBody: Buffer | string, header: string | undefined) =>
  !!header?.startsWith('sha256=') && validHmac(appSecret, rawBody, header.slice(7));

// Razorpay sends "X-Razorpay-Signature: <hex>" signed with the webhook secret.
export const validRazorpaySignature = validHmac;
