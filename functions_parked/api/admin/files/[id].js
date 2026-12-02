// /api/admin/files/[id]
//  GET      → full file detail
//  PUT      → update operational fields (status/backup/primary storage)
//  DELETE   → remove file from R2, Google Drive, and the database
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { audit } from '../../lib/audit.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const row = await supa.one('storage_files_admin', { id: `eq.${ctx.params.id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');
  return json({ ok: true, file: row });
});

export const onRequestPut = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env, waitUntil } = ctx;
  const supa = newSupabase(cfg);
  const id = ctx.params.id;
  const row = await supa.one('storage_files', { id: `eq.${id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');

  const body = await request.json().catch(() => ({}));
  const patch = {};

  // --- Status transitions ----------------------------------------------------
  if (body.status && body.status !== row.status) {
    if (body.status === 'published') {
      if (row.status === 'quarantined') {
        throw new ApiError(400, 'quarantine_required', 'File is flagged by the malware scan — review it locally before publishing, or delete it.');
      }
      if (!cfg.VT_API_KEY && body.confirm_scanned !== true) {
        throw new ApiError(
          400,
          'scan_confirmation_required',
          'VirusTotal is not configured. IS policy: confirm you scanned the file locally with an antivirus, then resend with { status: "published", confirm_scanned: true }.'
        );
      }
      if (row.status === 'uploading') {
        throw new ApiError(409, 'upload_incomplete', 'Finish the upload first (complete the pending upload in the Uploads tab).');
      }
    }
    patch.status = body.status;
  }

  // --- Backup toggle ---------------------------------------------------------
  if (typeof body.backup_enabled === 'boolean' && body.backup_enabled !== row.backup_enabled) {
    patch.backup_enabled = body.backup_enabled;
    if (body.backup_enabled === true && !row.google_drive_file_id && row.storage_target === 'both') {
      patch.backup_status = 'pending';
    }
  }

  // --- Primary storage switch (Drive fallback if an emergency requires it) ---
  if (body.primary_storage && body.primary_storage !== row.primary_storage) {
    if (body.primary_storage === 'google_drive') {
      if (row.storage_target === 'cloudflare_r2' && !row.google_drive_file_id) {
        throw new ApiError(400, 'no_drive_copy', 'Switching primary storage to Google Drive requires a finished backup (upload with "Both", or run Backup now).');
      }
      patch.primary_storage = 'google_drive';
    } else if (body.primary_storage === 'cloudflare_r2') {
      patch.primary_storage = 'cloudflare_r2';
    } else {
      throw new ApiError(400, 'bad_primary', 'primary_storage must be cloudflare_r2 or google_drive.');
    }
  }

  if (Object.keys(patch).length === 0) return json({ ok: true, file: row, note: 'No changes.' });

  const updated = await supa.update('storage_files', patch, { id: `eq.${id}` });
  const fresh = updated && updated[0] ? updated[0] : row;

  if (patch.backup_enabled === true && !row.google_drive_file_id && cfg.canUseDrive) {
    // Refresh-and-retry chains belong in the backup lib; ignore failures.
    waitUntil(
      import('../../lib/drive.js')
        .then((m) => m.backupFileToDrive(cfg, supa, { ...fresh, google_drive_file_id: fresh.google_drive_file_id }))
        .catch((e) => console.error('[zansoft] backup trigger failed', e.message))
    );
  }

  await audit(supa, { action: 'file_updated', entityType: 'storage_file', entityId: id, detail: patch, ip: clientIP(request) });
  const detailRow = await supa.one('storage_files_admin', { id: `eq.${id}` });
  return json({ ok: true, file: detailRow ?? fresh });
});

export const onRequestDelete = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env, waitUntil } = ctx;
  const supa = newSupabase(cfg);
  const id = ctx.params.id;
  const row = await supa.one('storage_files', { id: `eq.${id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');

  const cleanup = [
    { storage: 'r2', p: row.stored_r2 && row.r2_object_key ? deleteR2(cfg, row.r2_object_key) : Promise.resolve('absent') },
    {
      storage: 'drive',
      p: row.google_drive_file_id && cfg.canUseDrive
        ? deleteDrive(cfg, supa, row.google_drive_file_id)
        : Promise.resolve('absent'),
    },
  ];
  const state = {};
  for (const c of cleanup) {
    try {
      state[c.storage] = 'deleted';
      await c.p;
    } catch (e) {
      state[c.storage] = `cleanup_failed: ${e.message}`;
      console.error('[zansoft] delete cleanup', c.storage, e.message);
    }
  }

  await supa.delete('storage_files', { id: `eq.${id}` });
  await audit(supa, { action: 'file_deleted', entityType: 'storage_file', entityId: id, detail: { filename: row.filename, ...state }, ip: clientIP(request) });
  return json({ ok: true, deleted: { r2: state.r2, drive: state.drive } });
});

async function deleteR2(cfg, key) {
  const { deleteObject } = await import('../../lib/r2.js');
  return deleteObject(cfg, key);
}

async function deleteDrive(cfg, supa, driveFileId) {
  const drive = await import('../../lib/drive.js');
  const token = await drive.getAccessToken(cfg, supa);
  return drive.driveDelete(token, driveFileId);
}
