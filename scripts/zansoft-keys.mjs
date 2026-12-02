#!/usr/bin/env node
// ZanSoft key helpers (run locally with Node 18+):
//   node scripts/zansoft-keys.mjs hash "MyPassword"      PBKDF2 hash for ADMIN_PASSWORD_HASH
//   node scripts/zansoft-keys.mjs secrets               SESSION_SECRET + ENCRYPTION_KEY
//   node scripts/zansoft-keys.mjs totp                  ADMIN_TOTP_SECRET + otpauth URI
import { webcrypto as crypto } from 'node:crypto';
import { pbkdf2 } from 'node:crypto';

const [, , cmd, arg] = process.argv;

function b64(buf) {
  return Buffer.from(buf).toString('base64');
}

function base32Encode(buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

if (cmd === 'hash') {
  if (!arg || arg.length < 8) {
    console.error('Usage: node scripts/zansoft-keys.mjs hash "PasswordAtLeast8Chars"');
    process.exit(1);
  }
  const iterations = 310000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  pbkdf2(arg, salt, iterations, 32, 'sha256', (err, derived) => {
    if (err) throw err;
    console.log(`\nAdd this to your environment (wrangler pages secret put ADMIN_PASSWORD_HASH):`);
    console.log(`\npbkdf2-sha256$${iterations}$${b64(salt)}$${b64(derived)}\n`);
  });
} else if (cmd === 'secrets') {
  console.log('Generate the values, then:  npx wrangler pages secret put <NAME>');
  console.log(`\nSESSION_SECRET=${Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64')}`);
  console.log(`ENCRYPTION_KEY=${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}\n`);
} else if (cmd === 'totp') {
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
  console.log(`ADMIN_TOTP_SECRET=${secret}`);
  const acct = encodeURIComponent('admin@zansoft');
  console.log(`\nAuthenticator URI (paste into Google Authenticator/Aegis as "text entry"):`);
  console.log(`otpauth://totp/ZanSoft%20Admin:${acct}?secret=${secret}&issuer=ZanSoft&digits=6&period=30\n`);
} else {
  console.log('Usage:');
  console.log('  node scripts/zansoft-keys.mjs hash "YourPassword"   → ADMIN_PASSWORD_HASH value');
  console.log('  node scripts/zansoft-keys.mjs secrets               → SESSION_SECRET + ENCRYPTION_KEY');
  console.log('  node scripts/zansoft-keys.mjs totp                  → ADMIN_TOTP_SECRET');
}
