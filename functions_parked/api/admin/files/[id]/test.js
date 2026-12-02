// GET /api/admin/files/[id]/test — "Test download availability" button.
// Verifies the R2 object (HEAD: exists, size, content-type, disposition) and,
// when a backup exists, the Drive copy (metadata + size). Persists result.
import { guard, json, ApiError, clientIP } from '../../../../lib/http.js';
import { adminGuard } from '../../../../lib/auth.js';
import { newSupabase } from '../../../../lib/supabase.js';
import { headObject, md5FromEtag } from '../../../../lib/r2.js';
import { audit } from '../../../../lib/audit.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request } = ctx;
  const supa = newSupabase(cfg);
  const row = await supa.one('storage_files_admin', { id: `eq.${ctx.params.id}` });
  if (!row) throw new ApiError(404, 'not_found', 'File not found.');

  const result = { r2: null, drive: null, ok: false };

  if (row.r2_object_key) {
    try {
      const meta = row.stored_r2 ? await headObject(cfg, row.r2_object_key) : null;
      if (!meta) {
        result.r2 = { ok: false, error: row.stored_r2 ? 'Object missing from R2.' : 'Upload not finished yet.' };
      } else if (Number(meta.size) !== Number(row.file_size)) {
        result.r2 = { ok: false, error: `Size mismatch (R2 ${meta.size} vs db ${row.file_size}).` };
      } else {
        result.r2 = {
          ok: true,
          size: meta.size,
          etag: meta.etag.replace(/"/g, ''),
          md5: md5FromEtag(meta.etag),
          contentType: meta.contentType,
          contentDisposition: meta.contentDisposition,
        };
      }
    } catch (e) {
      result.r2 = { ok: false, error: e.message };
    }
  }

  if (row.google_drive_file_id) {
    if (!cfg.canUseDrive) {
      result.drive = { ok: false, error: 'Drive not configured.' };
    } else {
      try {
        const drive = await import('../../../../lib/drive.js');
        const token = await drive.getAccessToken(cfg, supa);
        const meta = await drive.driveFileMeta(token, row.google_drive_file_id);
        result.drive = {
          ok: Number(meta.size) === Number(row.file_size),
          size: Number(meta.size),
          name: meta.name,
          md5: meta.md5Checksum || null,
          trashed: Boolean(meta.trashed || meta.explicitlyTrashed),
        };
        if (result.drive.ok === false) result.drive.error = 'Size mismatch between database and Drive copy.';
      } catch (e) {
        result.drive = { ok: false, error: e.message, action: e.action || null };
      }
    }
  }

  const ok = (result.r2 === null || result.r2.ok === true) && (result.drive === null || result.drive.ok === true) && (result.r2 !== null || result.drive !== null);
  await supa.update('storage_files', { last_test_at: new Date().toISOString(), last_test_ok: ok }, { id: `eq.${row.id}` });
  if (!ok) {
    await audit(supa, { action: 'test_failed', entityType: 'storage_file', entityId: row.id, detail: { r2: result.r2?.error, drive: result.drive?.error }, ip: clientIP(request) });
  }
  return json({ ok, result });
});
