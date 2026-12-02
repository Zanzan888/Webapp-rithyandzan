// GET /api/admin/files — file list + storage usage summary for the dashboard.
import { guard, json } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const url = new URL(ctx.request.url);

  const filters = {};
  if (url.searchParams.get('app_id')) filters.application_id = `eq.${url.searchParams.get('app_id')}`;
  if (url.searchParams.get('status')) filters.status = `eq.${url.searchParams.get('status')}`;
  if (url.searchParams.get('backup_status')) filters.backup_status = `eq.${url.searchParams.get('backup_status')}`;

  const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
  const files = await supa.listWhere('storage_files_admin', {
    filters,
    order: 'created_at.desc',
    limit: String(limit),
  });

  const usageRaw = await supa.list('storage_usage', { limit: 1 }).catch(() => []);
  const usage = usageRaw && usageRaw[0] ? usageRaw[0] : null;

  return json({
    ok: true,
    files,
    usage: usage
      ? {
          filesTotal: Number(usage.files_total),
          filesPublished: Number(usage.files_published),
          filesPending: Number(usage.files_pending),
          filesFlagged: Number(usage.files_flagged),
          bytesTotal: Number(usage.bytes_total),
          bytesR2: Number(usage.bytes_r2),
          bytesDrive: Number(usage.bytes_drive),
          backupsVerified: Number(usage.backups_verified),
          backupsInFlight: Number(usage.backups_in_flight),
          backupsFailed: Number(usage.backups_failed),
        }
      : null,
  });
});
