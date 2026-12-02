// Admin sign-in. Password rotates against a PBKDF2-SHA256 hash stored as an
// encrypted Pages secret; optional TOTP second factor; per-IP rate limiting; audited.
import { guard, json, rateLimit, clientIP, ApiError, assertSameSiteWrite } from '../../lib/http.js';
import { getConfig } from '../../lib/env.js';
import { verifyPasswordHash, totpVerify } from '../../lib/crypto.js';
import { createSessionToken, sessionCookie } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { audit } from '../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const { request, env, waitUntil } = ctx;
  assertSameSiteWrite(request);
  rateLimit(request, 'auth', getConfig(env).AUTH_RATE_PER_MIN);
  const cfg = getConfig(env);

  let body;
  try { body = await request.json(); } catch { throw new ApiError(400, 'bad_json', 'Send JSON: { password, totp? }.'); }
  const password = String(body?.password ?? '');
  const totp = String(body?.totp ?? '');

  const supa = newSupabase(cfg);
  const ip = clientIP(request);

  if (!cfg.ADMIN_PASSWORD_HASH) {
    throw new ApiError(500, 'not_provisioned', 'ADMIN_PASSWORD_HASH is not configured. Run: node scripts/zansoft-keys.mjs hash "your password".');
  }
  const validPassword = await verifyPasswordHash(cfg.ADMIN_PASSWORD_HASH, password);
  if (!validPassword) {
    waitUntil(audit(supa, { action: 'login_failed', entityType: 'admin', ip }));
    throw new ApiError(401, 'bad_credentials', 'Invalid credentials.');
  }

  if (cfg.ADMIN_TOTP_SECRET) {
    const totpOk = await totpVerify(cfg.ADMIN_TOTP_SECRET, totp);
    if (!totpOk) {
      waitUntil(audit(supa, { action: 'login_failed', entityType: 'admin', detail: { reason: 'totp' }, ip }));
      throw new ApiError(401, 'totp_required', 'Invalid or missing authenticator code.');
    }
  }

  const token = await createSessionToken(cfg);
  cfg._secureCookie = request.url.startsWith('https:');
  waitUntil(audit(supa, { action: 'login_success', entityType: 'admin', ip }));
  return json(
    { ok: true, totpEnabled: Boolean(cfg.ADMIN_TOTP_SECRET) },
    200,
    { 'Set-Cookie': sessionCookie(cfg, token) }
  );
});
