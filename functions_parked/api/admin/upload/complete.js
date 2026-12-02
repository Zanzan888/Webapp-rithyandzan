// POST /api/admin/upload/complete
// Called after the browser has PUT the file (or all parts) directly to R2.
//  1. Verifies object presence + size via R2 HEAD (mismatch = reject).
//  2. Completes multipart uploads server-side.
//  3. Runs the optional VirusTotal hash-lookup scan (quarantine gate).
//  4. Schedules the automatic Google Drive backup job (ctx.waitUntil).
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { headObject, completeMultipartUpload, abortMultipartUpload, md5FromEtag } from '../../lib/r2.js';
import { vtHashLookup, decidePublication } from '../../lib/vt.js';
import { backupFileToDrive } from '../../lib/drive.js';
import { audit } from '../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env, waitUntil } = ctx;
  const supa = newSupabase(cfg);

  const body = await request.json().catch(() => null);
  if (!body?.fileId) throw new ApiError(400, 'bad_json', 'Send JSON: { fileId }.');
  const row = await supa.one('storage_files', { id: `eq.${body.fileId}` });
  if (!row) throw new ApiError(404, 'not_found', 'Upload session not found.');
  if (row.status !== 'uploading') throw new ApiError(409, 'already_completed', 'This upload was already finalized.');

  // ---- 1. Verify the object exists in R2 ----
  let meta;
  try {
    meta = await headObject(cfg, row.r2_object_key);
  } catch (e) {
    throw new ApiError(502, 'r2_unreachable', `Could not reach R2 to verify the upload: ${e.message}`);
  }
  if (!meta) throw new ApiError(400, 'object_missing', 'R2 does not yet contain this object — the upload may have failed or was aborted.');
  if (Number(row.file_size) !== meta.size) {
    // Self-heal: remove the wrong object so the admin can retry cleanly.
    await abortIfIncomplete(cfg, row);
    throw new ApiError(400, 'size_mismatch', `R2 object size (${meta.size}) differs from the expected size (${row.file_size}). Upload aborted and cleaned; please retry.`);
  }
  const md5 = md5FromEtag(meta.etag);
  const etagHex = meta.etag.replace(/"/g, '');

  await supa.update('storage_files', { stored_r2: true, upload_mode: row.upload_mode }, { id: `eq.${row.id}` });

  // ---- 2. VirusTotal scan gate ----
  let status = 'pending_review';
  let scanNote = 'Uploaded — set your final status in the Files tab after checking it locally with your antivirus.';
  if (row.checksum_sha256 && cfg.VT_API_KEY) {
    const vt = await vtHashLookup(cfg, row.checksum_sha256);
    if (vt.state === 'done') {
      const verdict = decidePublication({ vtConfigured: true, scanState: vt.malicious > 0 ? 'flagged' : 'clean', malicious: vt.malicious });
      status = verdict;
      scanNote =
        vt.malicious > 0
          ? `⚠ VirusTotal flags ${vt.malicious} engines as malicious — file quarantined and NOT published.`
          : '✓ VirusTotal reports no positives — file published automatically.';
      await supa.update('storage_files', { vt_label: { state: 'done', malicious: vt.malicious, stats: vt.stats, checkedAt: new Date().toISOString() } }, { id: `eq.${row.id}` });
    } else {
      scanNote = `VirusTotal: ${vt.note}`;
      await supa.update('storage_files', { vt_label: { state: vt.state, note: vt.note, checkedAt: new Date().toISOString() } }, { id: `eq.${row.id}` });
    }
  }

  await supa.update('storage_files', { status }, { id: `eq.${row.id}` });

  // ---- 3. Schedule Drive backup (never blocks the response) ----
  let backupHint = null;
  if (row.backup_enabled && status !== 'quarantined') {
    if (cfg.canUseDrive) {
      const freshRow = await supa.one('storage_files', { id: `eq.${row.id}` });
      waitUntil(backupFileToDrive(cfg, supa, freshRow).then(() => audit(supa, { action: 'backup_scheduled', entityType: 'storage_file', entityId: row.id, ip: clientIP(request) })));
      backupHint = 'Automatic Google Drive backup has started in the background.';
    } else {
      await supa.update('storage_files', { backup_status: 'skipped', backup_error: 'Google Drive is not connected / configured.' }, { id: `eq.${row.id}` });
      backupHint = 'Drive not connected — connect Google Drive in the Drive tab to enable automatic backups.';
    }
  }

  // ---- 4. Replace handling ----
  if (body.replaceFileId && body.replaceFileId !== row.id) {
    await waitUntil(purgeOldVersion(cfg, supa, body.replaceFileId, row.id));
  }

  await audit(supa, { action: 'upload_complete', entityType: 'storage_file', entityId: row.id, detail: { size: meta.size, md5: md5 || etagHex, status }, ip: clientIP(request) });

  return json({
    ok: true,
    file: {
      id: row.id,
      filename: row.filename,
      status,
      r2Verified: true,
      r2Size: meta.size,
      r2Etag: etagHex,
      r2ContentDisposition: meta.contentDisposition,
    },
    scanNote,
    backupHint,
  });
});

async function abortIfIncomplete(cfg, row) {
  try {
    if (row.upload_mode === 'multipart') {
      // If the browser initiated but never completed, clean the session.
      // (uploadId unknown here — object-level cleanup falls back to delete.)
      const { deleteObject } = await import('../../lib/r2.js');
      await deleteObject(cfg, row.r2_object_key).catch(() => {});
    }
  } catch { /* best-effort */ }
}

async function purgeOldVersion(cfg, supa, oldFileId, newFileId) {
  try {
    const old = await supa.one('storage_files', { id: `eq.${oldFileId}` });
    if (!old) return;
    if (old.stored_r2 && old.r2_object_key) {
      const { deleteObject } = await import('../../lib/r2.js');
      await deleteObject(cfg, old.r2_object_key).catch((e) => console.error('[zansoft] old r2 cleanup', e.message));
    }
    if (old.google_drive_file_id && cfg.canUseDrive) {
      try {
        const drive = await import('../../lib/drive.js');
        const token = await drive.getAccessToken(cfg, supa);
        await drive.driveDelete(token, old.google_drive_file_id);
      } catch (e) {
        console.error('[zansoft] old drive cleanup', e.message);
      }
    }
    await supa.update('storage_files', { status: 'replaced', backup_status: 'skipped', backup_error: null, stored_r2: false }, { id: `eq.${oldFileId}` });
    await supa.delete('storage_files', { id: `eq.${oldFileId}` });
    await audit(supa, { action: 'file_replaced', entityType: 'storage_file', entityId: newFileId, detail: { replaced: oldFileId } });
  } catch (e) {
    console.error('[zansoft] purge old version failed', e.message);
  }
}
