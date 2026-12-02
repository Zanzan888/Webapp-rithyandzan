// Current admin session probe (used by admin.html on load).
import { guard, json, ApiError } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const driveRow = await supa.one('drive_accounts', { id: 'eq.1' }).catch(() => null);
  return json({
    ok: true,
    admin: true,
    driveConfigured: cfg.driveConfigured,
    driveConnected: Boolean(driveRow),
    vtConfigured: Boolean(cfg.VT_API_KEY),
    downloadMode: cfg.DOWNLOAD_MODE,
    maxFileGb: cfg.MAX_FILE_GB,
  });
});
