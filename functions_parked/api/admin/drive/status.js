// GET /api/admin/drive/status — connection health + storage quota for the
// dashboard Drive tab. Verifies the token actually refreshes.
import { guard, json, ApiError } from '../../../lib/http.js';
import { adminGuard } from '../../../lib/auth.js';
import { requireDrive } from '../../../lib/env.js';
import { getAccessToken, driveAbout } from '../../../lib/drive.js';
import { newSupabase } from '../../../lib/supabase.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const account = await supa.one('drive_accounts', { id: 'eq.1' });

  if (!cfg.canUseDrive) {
    return json({
      ok: true,
      connected: false,
      configured: cfg.driveConfigured,
      note: cfg.driveConfigured
        ? 'ENCRYPTION_KEY missing — add it as a secret before connecting Drive.'
        : 'Set DRIVE_CLIENT_ID / DRIVE_CLIENT_SECRET (secrets) to enable Drive.',
    });
  }
  if (!account) {
    return json({ ok: true, connected: false, configured: true, note: 'Not connected yet — use "Connect Google Drive".' });
  }

  try {
    requireDrive(cfg);
    const token = await getAccessToken(cfg, supa);
    const about = await driveAbout(token);
    const q = about.storageQuota || {};
    await supa.update('drive_accounts', { healthy: true, last_error: null, quota_json: q }, { id: 'eq.1' });
    return json({
      ok: true,
      connected: true,
      email: account.email,
      displayName: account.display_name || account.display_name_after_refresh || null,
      scope: account.scope,
      rootFolder: account.root_folder || null,
      usageBytes: Number(q.usage ?? 0),
      limitBytes: q.limit ? Number(q.limit) : null,
      driveUsageBytes: Number(q.usageInDrive ?? q.usage ?? 0),
      healthy: true,
      updatedAt: new Date().toISOString(),
    });
  } catch (e) {
    await supa.update('drive_accounts', { healthy: false, last_error: e.message }, { id: 'eq.1' }).catch(() => {});
    return json(
      { ok: false, connected: true, healthy: false, error: e.message, action: e.action || null },
      e.status === 401 || e.action === 'connect' ? 401 : 502
    );
  }
});
