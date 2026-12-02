// POST /api/admin/files/[id]/backup — trigger / re-run the Drive backup job.
// Also GET: quick status poll for the "Monitor backup status" panel.
import { guard, json, ApiError, clientIP } from '../../../../lib/http.js';
import { adminGuard } from '../../../../lib/auth.js';
import { newSupabase } from '../../../../lib/supabase.js';
import { backupFileToDrive } from '../../../../lib/drive.js';
import { audit } from '../../../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const id = ctx.params.id;
  const row = await supa.one('storage_files_admin', { id: `eq.${id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');
  if (!cfg.canUseDrive) {
    await supa.update('storage_files', { backup_status: 'skipped', backup_error: 'Google Drive not connected/configured.' }, { id: `eq.${id}` });
    throw new ApiError(400, 'drive_not_ready', 'Connect Google Drive first (Drive tab).');
  }
  if (row.backup_status === 'uploading') throw new ApiError(409, 'already_running', 'Backup already in flight — poll the Files tab.');
  if (!row.r2_object_key || !row.stored_r2) throw new ApiError(400, 'no_r2_source', 'Drive backups copy from Cloudflare R2 — finish the R2 upload first.');

  ctx.waitUntil(
    backupFileToDrive(cfg, supa, row).catch((e) => console.error('[zansoft] backup crashed', e.message))
  );
  await audit(supa, { action: 'backup_triggered', entityType: 'storage_file', entityId: id, ip: clientIP(ctx.request) });
  return json({ ok: true, queued: true });
});

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const row = await supa.one('storage_files_admin', { id: `eq.${ctx.params.id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');
  return json({
    ok: true,
    backup: {
      status: row.backup_status,
      enabled: row.backup_enabled,
      driveFileId: row.google_drive_file_id,
      error: row.backup_error,
      lastBackupAt: row.last_backup_at,
    },
  });
});
