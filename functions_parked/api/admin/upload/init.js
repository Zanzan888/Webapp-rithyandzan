// POST /api/admin/upload/init
// Validates the upload and returns either:
//  - a presigned single PUT URL (browser PUTs the file straight to R2), or
//  - multipart: an uploadId + presigned part URLs for large files.
// Multi-GB installers NEVER flow through this function.
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { validateUploadName, validateSize, validateSha256, contentDisposition, validateStorageTarget } from '../../lib/validate.js';
import { audit } from '../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env } = ctx;
  const supa = newSupabase(cfg);

  const body = await request.json().catch(() => null);
  if (!body) throw new ApiError(400, 'bad_json', 'Send JSON: { application_id, filename, size, sha256, storage_target, backup_enabled, replace_file_id? }');

  const appRow = await supa.one('applications', { id: `eq.${body.application_id}` });
  if (!appRow) throw new ApiError(404, 'app_not_found', 'Application not found — configure it in the Applications tab first.');

  const file = validateUploadName(body.filename);
  const size = validateSize(body.size, cfg);
  const sha256 = body.sha256 ? validateSha256(body.sha256) : null;
  const storageTarget = validateStorageTarget(body.storage_target ?? 'both');

  if (sha256) {
    const dup = await supa.one('storage_files', {
      checksum_sha256: `eq.${sha256}`,
      status: 'eq.published',
      application_id: `eq.${appRow.id}`,
    });
    if (dup) throw new ApiError(409, 'duplicate_file', `This exact file is already uploaded and published for this application ("${dup.filename}").`);
  }

  if (storageTarget === 'google_drive') {
    const maxBytes = cfg.MAX_PROXY_UPLOAD_MB * 1024 ** 2;
    if (size > maxBytes) {
      throw new ApiError(
        400,
        'drive_target_too_large',
        `Drive-only uploads go through the authorized upload proxy and are limited to ${cfg.MAX_PROXY_UPLOAD_MB} MB. Pick "Cloudflare R2" or "Both" for large files.`
      );
    }
  }

  const settings = await loadSettings(supa);
  const backupEnabled = storageTarget === 'both' && settings.auto_backup !== false && body.backup_enabled !== false;

  // Optional: replace an existing file with this upload.
  let replaceTarget = null;
  if (body.replace_file_id) {
    replaceTarget = await supa.one('storage_files', { id: `eq.${body.replace_file_id}` });
    if (!replaceTarget) throw new ApiError(404, 'replace_target_missing', 'The file to replace no longer exists.');
  }

  const fileId = crypto.randomUUID();
  const objectKey = `apps/${appRow.slug}/${fileId}/${file.asciiName}`;
  const disposition = contentDisposition(file.name, file.asciiName);

  let r2Plan = null;
  if (storageTarget !== 'google_drive') {
    const { presignPutObject, createMultipartUpload, presignPutPart, multipartPlan } = await import('../../lib/r2.js');
    if (size > cfg.MULTIPART_THRESHOLD_MB * 1024 ** 2) {
      const plan = multipartPlan(size, cfg);
      const { uploadId, parts } = { uploadId: await createMultipartUpload(cfg, objectKey, { contentType: file.mime, contentDisposition: disposition }), parts: plan.parts };
      const urls = [];
      for (let i = 0; i < parts.length; i += 25) {
        const slice = parts.slice(i, i + 25);
        const batch = await Promise.all(slice.map((p) => presignPutPart(cfg, objectKey, uploadId, p.partNumber, cfg.UPLOAD_URL_TTL)));
        batch.forEach((u, j) => urls.push({ partNumber: slice[j].partNumber, url: u, start: slice[j].start, size: slice[j].size }));
      }
      r2Plan = {
        mode: 'multipart',
        uploadId,
        objectKey,
        partSize: plan.partSize,
        parts: urls,
        headers: {},
      };
    } else {
      const signed = await presignPutObject(cfg, objectKey, { contentType: file.mime, contentDisposition: disposition, expiresSeconds: cfg.UPLOAD_URL_TTL });
      r2Plan = {
        mode: 'single',
        objectKey,
        url: signed.url,
        headers: signed.headers,
      };
    }
  }

  const row = await supa.insert('storage_files', {
    id: fileId,
    application_id: appRow.id,
    filename: file.name,
    file_size: size,
    mime_type: file.mime,
    r2_object_key: storageTarget === 'google_drive' ? null : objectKey,
    primary_storage: storageTarget === 'google_drive' ? 'google_drive' : 'cloudflare_r2',
    storage_target: storageTarget,
    backup_status: backupEnabled ? 'pending' : 'none',
    backup_enabled: backupEnabled,
    upload_mode: r2Plan ? r2Plan.mode : null,
    checksum_sha256: sha256,
    status: 'uploading',
    uploaded_by: 'admin',
  });
  if (Array.isArray(row)) row = row[0];

  await audit(supa, {
    action: 'upload_init',
    entityType: 'storage_file',
    entityId: fileId,
    detail: { filename: file.name, size, storageTarget, backupEnabled, replace: Boolean(replaceTarget) },
    ip: clientIP(request),
  });

  return json({
    ok: true,
    file: {
      id: fileId,
      filename: file.name,
      size,
      mimeType: file.mime,
      storageTarget,
      backupEnabled,
      primaryStorage: row.primary_storage,
    },
    r2: r2Plan,
    driveTarget: storageTarget === 'google_drive',
  });
});

async function loadSettings(supa) {
  const rows = await supa.list('site_settings', { limit: 100 }).catch(() => []);
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return map;
}
