// PUT/POST /api/admin/upload/drive?fileId=<uuid>
// Drive-only storage target: the admin's browser PUTs the raw file body here
// and this function streams it straight into a Drive resumable session with
// the server-side OAuth token. The token never reaches the browser and no
// drive.google.com URL is ever exposed. Size is capped (default 90 MB) via
// MAX_PROXY_UPLOAD_MB because this is the only flow that proxies bytes.
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { vtHashLookup, decidePublication } from '../../lib/vt.js';
import { getAccessToken, uploadResumableToDrive, verifyBackup } from '../../lib/drive.js';
import { audit } from '../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env, waitUntil } = ctx;
  const supa = newSupabase(cfg);

  const fileId = new URL(request.url).searchParams.get('fileId');
  if (!fileId) throw new ApiError(400, 'missing_file_id', 'fileId query parameter required.');
  const row = await supa.one('storage_files', { id: `eq.${fileId}` });
  if (!row || row.storage_target !== 'google_drive') throw new ApiError(404, 'not_found', 'Upload session not found or wrong storage target.');
  if (row.status !== 'uploading') throw new ApiError(409, 'already_completed', 'This upload was already finalized.');

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (!declaredLength) throw new ApiError(400, 'length_required', 'Content-Length header required for Drive uploads.');
  if (declaredLength > cfg.MAX_PROXY_UPLOAD_MB * 1024 ** 2) {
    throw new ApiError(400, 'drive_target_too_large', `Limit is ${cfg.MAX_PROXY_UPLOAD_MB} MB for the Drive proxy path.`);
  }
  if (declaredLength !== Number(row.file_size)) {
    throw new ApiError(400, 'size_mismatch', 'Uploaded size does not match the initialized file.');
  }

  if (!request.body) throw new ApiError(400, 'empty_body', 'File body required.');
  const accessToken = await getAccessToken(cfg, supa);
  const account = await supa.one('drive_accounts', { id: 'eq.1' });

  const driveResult = await uploadResumableToDrive(
    {
      name: row.filename,
      mimeType: row.mime_type,
      size: declaredLength,
      accessToken,
      folderId: account?.root_folder || cfg.DRIVE_ROOT_FOLDER_ID || null,
      description: `ZanSoft backup — ${row.filename} (sha256 ${row.checksum_sha256 || 'n/a'})`,
    },
    // Feed the drive session straight from the request stream (single chunk).
    async (offset, length) => {
      if (offset !== 0) throw new Error('unexpected second chunk');
      return request.body.getReader ? await readAllBuffer(request.body, length) : new ArrayBuffer(0);
    }
  );

  const verified = await verifyBackup(cfg, accessToken, { ...row, google_drive_file_id: driveResult.id, r2_object_key: null }, driveResult);

  // Optional scan gate before publishing.
  let status = 'pending_review';
  if (row.checksum_sha256 && cfg.VT_API_KEY) {
    const vt = await vtHashLookup(cfg, row.checksum_sha256);
    if (vt.state === 'done') {
      status = decidePublication({ vtConfigured: true, scanState: vt.malicious > 0 ? 'flagged' : 'clean' });
      await supa.update('storage_files', { vt_label: { state: 'done', malicious: vt.malicious, stats: vt.stats, checkedAt: new Date().toISOString() } }, { id: `eq.${row.id}` });
    }
  }

  await supa.update(
    'storage_files',
    {
      google_drive_file_id: driveResult.id,
      backup_status: 'verified',
      last_backup_at: new Date().toISOString(),
      status,
    },
    { id: `eq.${row.id}` }
  );

  await audit(supa, {
    action: 'drive_upload_complete',
    entityType: 'storage_file',
    entityId: row.id,
    detail: { driveFileId: driveResult.id, verification: verified.method, status },
    ip: clientIP(request),
  });

  return json({ ok: true, driveFileId: driveResult.id, verification: verified.method, status });
});

/** The request body arrives as a stream; Drive sessions demand exact ranges. */
async function readAllBuffer(bodyStream, expectedBytes) {
  const reader = bodyStream.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (received > expectedBytes) throw new Error('Body larger than declared Content-Length.');
  }
  const out = new Uint8Array(received);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out.buffer;
}
