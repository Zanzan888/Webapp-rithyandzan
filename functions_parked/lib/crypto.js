// Cryptography built on the Workers Web Crypto API.
// - HMAC-SHA256 signed session cookies
// - PBKDF2-SHA256 password hashing
// - AES-256-GCM token encryption at rest (Drive OAuth tokens)
// - TOTP (RFC 6238) for optional admin second factor

const enc = new TextEncoder();

function b64uEncode(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// ---------------------------- HMAC signing ----------------------------
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function hmacSign(secret, message) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return b64uEncode(sig);
}

export async function hmacVerify(secret, message, signatureB64u) {
  const expected = await hmacSign(secret, message);
  return timingSafeEqual(expected, signatureB64u);
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------- PBKDF2 password hash ----------------------------
// Stored format: pbkdf2-sha256$<iterations>$<base64-salt>$<base64-derived-key>
export async function pbkdf2Hash(password, saltB64, iterations = 310000, bits = 256) {
  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bitsOut = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, bits);
  return btoa(String.fromCharCode(...new Uint8Array(bitsOut)));
}

export async function verifyPasswordHash(stored, password) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') {
    throw new Error('ADMIN_PASSWORD_HASH is malformed. Regenerate with: node scripts/zansoft-keys.mjs hash "password"');
  }
  const [, iters, salt, hash] = parts;
  const candidate = await pbkdf2Hash(password, salt, Number(iters) || 310000);
  return timingSafeEqual(candidate, hash);
}

// ---------------------------- AES-256-GCM ----------------------------
// Ciphertext format: "<base64-iv>.<base64-ciphertext>"
function keyBytes(rawB64) {
  const raw = Uint8Array.from(atob(rawB64), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('ENCRYPTION_KEY must be a 32-byte base64 value (zansoft-keys.mjs secrets).');
  return raw;
}

export async function aesEncrypt(rawKeyB64, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', keyBytes(rawKeyB64), 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return `${b64uEncode(iv)}.${b64uEncode(ct)}`;
}

export async function aesDecrypt(rawKeyB64, payload) {
  const [ivB64, ctB64] = String(payload).split('.');
  if (!ivB64 || !ctB64) throw new Error('Malformed ciphertext.');
  const key = await crypto.subtle.importKey('raw', keyBytes(rawKeyB64), 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(ivB64) },
    key,
    b64uDecode(ctB64)
  );
  return new TextDecoder().decode(plain);
}

// ---------------------------- TOTP (RFC 6238) ----------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(str) {
  const clean = str.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of clean) {
    const idx = B32.indexOf(c);
    if (idx === -1) throw new Error('Invalid base32 (TOTP secret).');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

function hotp(secretBytes, counter) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const key = crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  // sign is async — hotp must be called via totpVerify await chain
  return key.then((k) => crypto.subtle.sign('HMAC', k, buf)).then((mac) => {
    const m = new Uint8Array(mac);
    const offset = m[m.length - 1] & 0xf;
    const code =
      (((m[offset] & 0x7f) << 24) | (m[offset + 1] << 16) | (m[offset + 2] << 8) | m[offset + 3]) % 1_000_000;
    return String(code).padStart(6, '0');
  });
}

export async function totpVerify(secret, code, window = 1, stepSeconds = 30) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secret) return false;
  const bytes = base32Decode(secret);
  const counter = Math.floor(Date.now() / 1000 / stepSeconds);
  for (let drift = -window; drift <= window; drift++) {
    const expected = await hotp(bytes, counter + drift);
    if (timingSafeEqual(expected, clean)) return true;
  }
  return false;
}

export { b64uEncode, b64uDecode };
