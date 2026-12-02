// Public: health/status endpoint for uptime monitors and the admin dashboard.
import { guard, json, rateLimit } from '../lib/http.js';
import { getConfig } from '../lib/env.js';
import { newSupabase } from '../lib/supabase.js';

export const onRequestGet = guard(async (ctx) => {
  rateLimit(ctx.request, 'health', 60);
  const cfg = getConfig(ctx.env);
  const checks = { database: 'fail', storage: 'fail', drive: cfg.canUseDrive ? 'configured' : 'not_configured' };
  const supa = newSupabase(cfg);

  await Promise.allSettled([
    supa.one('drive_accounts', { id: 'eq.1' }).then(
      (r) => { if (r && r.healthy !== true) checks.drive = 'degraded'; },
      () => {}
    ),
    supa.one('site_settings', { key: 'eq.auto_backup' }).then(
      (r) => { if (r && r.key === 'auto_backup') checks.database = 'ok'; },
      () => {}
    ),
    (async () => {
      const { headObject } = await import('../lib/r2.js');
      // A 404 miss still proves the bucket + credentials answer correctly.
      await headObject(cfg, '__health_probe__.bin');
      checks.storage = 'ok';
    })().catch(() => {}),
  ]);

  const ok = checks.database === 'ok' && checks.storage === 'ok';
  return json({ ok, checks, brand: cfg.BRAND_NAME, time: new Date().toISOString() }, ok ? 200 : 503);
});
