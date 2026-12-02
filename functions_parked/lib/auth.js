// Admin session: HMAC-signed cookie, HttpOnly + SameSite + Secure.
// TOTP optional second factor handled by the login endpoint.

import { hmacSign, hmacVerify, b64uEncode, b64uDecode } from './crypto.js';
import { parseCookies, isSecure, ApiError } from './http.js';

const COOKIE_NAME = 'zansoft_admin';
const SESSION_TTL_SECONDS = 8 * 60 * 60;

export async function createSessionToken(cfg) {
  const payload = {
    t: 'zansoft-admin',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const body = b64uEncode(JSON.stringify(payload));
  const sig = await hmacSign(cfg.SESSION_SECRET, body);
  return `${body}.${sig}`;
}

export function sessionCookie(cfg, token) {
  const secure = cfg._secureCookie ?? true;
  return `${COOKIE_NAME}=${token}; HttpOnly; Path=/; Max-Age=${SESSION_TTL_SECONDS}; SameSite=Strict${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict`;
}

export async function verifySessionToken(cfg, token) {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const ok = await hmacVerify(cfg.SESSION_SECRET, body, sig);
  if (!ok) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64uDecode(body)));
    if (payload.t !== 'zansoft-admin' || payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function getAdmin(cfg, request) {
  const cookies = parseCookies(request);
  return verifySessionToken(cfg, cookies[COOKIE_NAME]);
}

export { COOKIE_NAME, SESSION_TTL_SECONDS };

/**
 * Guard for admin endpoints. Verifies the session cookie; for writes also
 * enforces the X-Zansoft-Api header + same-origin (CSRF defense-in-depth).
 */
export async function requireAdmin(request) {
  const { getConfig } = await import('./env.js');
  const cfg = getConfig(request.env ?? {});
  const session = await getAdmin(cfg, request);
  if (!session) throw new ApiError(401, 'unauthorized', 'Admin session invalid or expired. Please sign in again.');
  return cfg;
}

// Convenience one-liner used by every admin endpoint:
export async function adminGuard(ctx) {
  const request = ctx.request;
  const { assertSameSiteWrite } = await import('./http.js');
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) assertSameSiteWrite(request);
  return requireAdmin(request);
}
