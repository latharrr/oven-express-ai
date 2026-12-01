import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

// Owner password is stored in env as "scrypt$<salt hex>$<hash hex>" (npm run hash-password).
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const got = scryptSync(password, Buffer.from(salt, 'hex'), expected.length);
  return expected.length === 64 && timingSafeEqual(expected, got);
}

export const SESSION_MS = 12 * 60 * 60 * 1000;
const sig = (secret: string, exp: number) => createHmac('sha256', secret).update(`owner.${exp}`).digest('hex');

export const makeSessionToken = (secret: string, now = Date.now()) => {
  const exp = now + SESSION_MS;
  return `${exp}.${sig(secret, exp)}`;
};

export function validSessionToken(secret: string, token: string | undefined, now = Date.now()): boolean {
  const [expStr, mac] = (token ?? '').split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < now || !mac || mac.length !== 64) return false;
  return timingSafeEqual(Buffer.from(sig(secret, exp), 'hex'), Buffer.from(mac, 'hex'));
}
