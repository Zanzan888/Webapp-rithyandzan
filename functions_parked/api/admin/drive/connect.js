// POST /api/admin/drive/connect — build the Google consent URL.
// The OAuth `state` value is stored in an HttpOnly, signed-lifetime-safe
// cookie (SameSite=Lax) and verified in the callback. No CSRF without it.
import { guard, json, ApiError } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { requireDrive } from '../../lib/env.js';
import { buildAuthUrl } from '../../lib/drive.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request } = ctx;
  requireDrive(cfg);

  const state = `so-${crypto.randomUUID()}`;
  const origin = new URL(request.url).origin;
  const url = buildAuthUrl(cfg, origin, state);

  const secure = origin.startsWith('https:');
  return json({ ok: true, url }, 200, {
    'Set-Cookie': `zansoft_oauth=${state}; HttpOnly; Path=/api/admin/drive; Max-Age=600; SameSite=Lax${secure ? '; Secure' : ''}`,
  });
});
