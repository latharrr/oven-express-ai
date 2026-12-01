import { createInterface } from 'node:readline/promises';
import { hashPassword } from './auth.ts';

// Prints OWNER_PASSWORD_HASH for .env. The password itself is never stored.
const rl = createInterface({ input: process.stdin, output: process.stdout });
const pw = process.argv[2] ?? (await rl.question('Owner password (12+ chars): '));
rl.close();
if (pw.length < 12) {
  console.error('Use at least 12 characters.');
  process.exit(1);
}
console.log(`OWNER_PASSWORD_HASH=${hashPassword(pw)}`);
