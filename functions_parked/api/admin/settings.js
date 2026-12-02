// GET/PUT /api/admin/settings — operational toggles (auto_backup etc.)
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { audit } from '../../lib/audit.js';

const ALLOWED_KEYS = new Map([
  ['auto_backup', 'boolean'],
  ['default_storage_target', ['cloudflare_r2', 'google_drive', 'both']],
  ['max_file_gb', 'number'],
  ['brand_notice', 'string'],
]);

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const rows = await supa.list('site_settings', { limit: 100 }).catch(() => []);
  return json({
    ok: true,
    settings: Object.fromEntries(rows.map((r) => [r.key, r.value])),
    serverUrls: {
      publicDownloadEndpoint: `${new URL(ctx.request.url).origin}/api/dl/<fileId>`,
      driveCallbackUrl: `${new URL(ctx.request.url).origin}/api/admin/drive/callback`,
    },
  });
});

export const onRequestPut = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const body = await ctx.request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new ApiError(400, 'bad_json', 'Send JSON settings.');
  const updates = [];
  for (const [key, value] of Object.entries(body)) {
    const type = ALLOWED_KEYS.get(key);
    if (!type) continue; // unknown keys ignored
    let normalized;
    if (type === 'boolean') {
      normalized = value === true || value === 'true' ? 'true' : 'false';
    } else if (type === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 1 || n > 100) throw new ApiError(400, 'bad_value', `max_file_gb must be 1..100.`);
      normalized = String(Math.floor(n));
    } else if (Array.isArray(type)) {
      if (!type.includes(value)) throw new ApiError(400, 'bad_value', `default_storage_target must be one of ${type.join(', ')}.`);
      normalized = value;
    } else {
      normalized = String(value).slice(0, 300);
    }
    updates.push({ key, value: normalized });
  }
  for (const u of updates) {
    await supa.insert('site_settings', { ...u, updated_at: new Date().toISOString() }, { upsert: true, onConflict: 'key' });
  }
  await audit(supa, { action: 'settings_updated', detail: Object.fromEntries(updates.map((u) => [u.key, u.value])), ip: clientIP(ctx.request) });
  const rows = await supa.list('site_settings', { limit: 100 }).catch(() => []);
  return json({ ok: true, settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
});
