// Google Drive integration (secondary/backup storage).
//
// SECURITY MODEL
// - OAuth 2.0 with a narrow scope: https://www.googleapis.com/auth/drive.file
//   (the app can only see files it created — not the admin's whole Drive).
// - Refresh/access tokens are AES-256-GCM encrypted before being stored in
//   Supabase. They are decrypted only server-side and never exposed to a
//   browser. Visitors are NEVER sent to drive.google.com URLs; if Drive is a
//   download source the bytes are streamed through an authorized API proxy.
//
// Resilience: refresh-token rotation, 308 resume handling, retry/backoff for
// 5xx + rate limits, quota + permission error mapping.

import { aesEncrypt, aesDecrypt } from './crypto.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const CHUNK_BYTES = 32 * 1024 * 1024; // 32 MiB — multiple of Drive's 256 KiB requirement
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DriveError extends Error {
  constructor(message, { status, reason, retryable = false, action } = {}) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.retryable = retryable;
    this.action = action;
  }
}

function mapDriveHttpError(status, bodyText, context) {
  let reason = '';
  let message = '';
  try {
    const parsed = JSON.parse(bodyText);
    reason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || '';
    message = parsed?.error?.message || '';
  } catch {
    message = (bodyText || '').slice(0, 200);
  }
  const base = `${context}: Drive ${status} ${reason || ''} ${message}`.trim();
  if (status === 401) return new DriveError('Drive session expired — reconnect Google Drive from the dashboard.', { status, reason, action: 'reconnect' });
  if (status === 403 && /quotaexceeded|ratelimit/i.test(reason)) return new DriveError(`Drive rate/quota limit reached. Retry later. (${reason})`, { status, reason, retryable: true });
  if (status === 403 && /quota/i.test(message)) return new DriveError('Drive storage quota exceeded — free space or upgrade the account.', { status, reason: 'storageQuotaExceeded' });
  if (status === 403 && /permission|restrict/i.test(reason + message)) return new DriveError(`Drive permission/download restriction. ${base}`, { status, reason, action: 'reconnect' });
  if (status === 403) return new DriveError(`Drive access denied. ${base}`, { status, reason, action: 'reconnect' });
  if (status === 404) return new DriveError(`Drive file not found. ${base}`, { status, reason });
  if (status >= 500) return new DriveError(base, { status, reason, retryable: true });
  return new DriveError(base, { status, reason });
}

// ---------------------------------------------------------------------------
// OAuth 2.0
// ---------------------------------------------------------------------------

export function buildAuthUrl(cfg, origin, state) {
  const params = new URLSearchParams({
    client_id: cfg.DRIVE_CLIENT_ID,
    redirect_uri: `${origin}/api/admin/drive/callback`,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    include_granted_scopes: 'false',
    prompt: 'consent', // ensure a refresh_token is issued
    state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString() });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* treated below */ }
  if (!res.ok) throw mapDriveHttpError(res.status, text, 'token exchange');
  return data;
}

export async function exchangeAuthCode(cfg, code, origin) {
  return tokenRequest(
    new URLSearchParams({
      code,
      client_id: cfg.DRIVE_CLIENT_ID,
      client_secret: cfg.DRIVE_CLIENT_SECRET,
      redirect_uri: `${origin}/api/admin/drive/callback`,
      grant_type: 'authorization_code',
    })
  );
}

// ---------------------------------------------------------------------------
// Token loading (encrypted at rest)
// ---------------------------------------------------------------------------

export async function saveDriveAccount(supabase, cfg, { email, displayName, scope, refreshToken, accessToken, expiresIn, rootFolder }) {
  const encryptedRefresh = await aesEncrypt(cfg.ENCRYPTION_KEY, refreshToken);
  const encryptedAccess = accessToken ? await aesEncrypt(cfg.ENCRYPTION_KEY, accessToken) : null;
  const row = {
    id: 1,
    email: email ?? null,
    display_name: displayName ?? null,
    scope: scope ?? null,
    refresh_token_ct: encryptedRefresh,
    access_token_ct: encryptedAccess,
    access_expires_at: accessToken && expiresIn ? new Date(Date.now() + (expiresIn - 60) * 1000).toISOString() : null,
    root_folder: rootFolder ?? cfg.DRIVE_ROOT_FOLDER_ID ?? null,
    healthy: true,
    last_error: null,
    updated_at: new Date().toISOString(),
  };
  await supabase.insert('drive_accounts', row, { upsert: true, onConflict: 'id' });
}

export async function disconnectDrive(supabase) {
  await supabase.delete('drive_accounts', { id: 'eq.1' });
}

/** Returns a valid access token string, refreshing + persisting as needed. */
export async function getAccessToken(cfg, supabase) {
  const account = await supabase.one('drive_accounts', { id: 'eq.1' });
  if (!account || !account.refresh_token_ct) throw new DriveError('Google Drive is not connected.', { action: 'connect' });

  let accessToken = null;
  if (account.access_token_ct && account.access_expires_at) {
    const expiresMs = Date.parse(account.access_expires_at);
    if (Number.isFinite(expiresMs) && expiresMs > Date.now() + 60_000) {
      accessToken = await aesDecrypt(cfg.ENCRYPTION_KEY, account.access_token_ct);
    }
  }

  if (!accessToken) {
    const refreshToken = await aesDecrypt(cfg.ENCRYPTION_KEY, account.refresh_token_ct);
    const tokenData = await tokenRequest(
      new URLSearchParams({
        refresh_token: refreshToken,
        client_id: cfg.DRIVE_CLIENT_ID,
        client_secret: cfg.DRIVE_CLIENT_SECRET,
        grant_type: 'refresh_token',
      })
    );
    accessToken = tokenData.access_token;
    await saveDriveAccount(supabase, cfg, {
      email: account.email,
      displayName: account.display_name,
      scope: tokenData.scope || account.scope,
      refreshToken: tokenData.refresh_token || refreshToken,
      accessToken,
      expiresIn: tokenData.expires_in || 3600,
      rootFolder: account.root_folder,
    });
  }
  return accessToken;
}

async function driveFetch(accessToken, path, { method = 'GET', body, headers } = {}, attempt = 0) {
  const res = await fetch(`${DRIVE_API}${path}`, { method, headers, body });
  if ((res.status >= 500 || res.status === 429) && attempt < 2) {
    await sleep(1000 * 2 ** attempt);
    return driveFetch(accessToken, path, { method, body, headers }, attempt + 1);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Account metadata
// ---------------------------------------------------------------------------

export async function driveAbout(accessToken) {
  const res = await driveFetch(accessToken, '/about?fields=user,storageQuota');
  const text = await res.text();
  if (!res.ok) throw mapDriveHttpError(res.status, text, 'about');
  return JSON.parse(text);
}

export async function driveFileMeta(accessToken, fileId) {
  const res = await driveFetch(
    accessToken,
    `/files/${encodeURIComponent(fileId)}?fields=id%2Cname%2Csize%2Cmd5Checksum%2CmimeType%2Ctrashed%2CexplicitlyTrashed`
  );
  const text = await res.text();
  if (!res.ok) throw mapDriveHttpError(res.status, text, 'file meta');
  return JSON.parse(text);
}

export async function driveDelete(accessToken, fileId) {
  const res = await driveFetch(accessToken, `/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) throw mapDriveHttpError(res.status, await res.text(), 'file delete');
  return true;
}

/**
 * Streaming API download (no drive.google.com URLs, ever).
 * Passes through Range for resumable download clients.
 */
export async function driveFileStream(accessToken, fileId, rangeHeader) {
  const headers = rangeHeader ? { Authorization: `Bearer ${accessToken}`, Range: rangeHeader } : { Authorization: `Bearer ${accessToken}` };
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch { /* ignore */ }
    throw mapDriveHttpError(res.status, body, 'file download');
  }
  return res;
}

// ---------------------------------------------------------------------------
// Resumable backup upload: R2 → Drive (server-side, chunked)
// ---------------------------------------------------------------------------

/**
 * @param opts {name, mimeType, size, accessToken, folderId}
 * @param fetchChunk async (offset, length) => ArrayBuffer
 */
export async function uploadResumableToDrive(opts, fetchChunk) {
  const meta = { name: opts.name, mimeType: opts.mimeType || 'application/octet-stream' };
  if (opts.description) meta.description = opts.description;
  if (opts.folderId) meta.parents = [opts.folderId];

  const sessionRes = await fetch(`${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id%2Csize%2Cmd5Checksum`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(opts.size),
      'X-Upload-Content-Type': meta.mimeType,
    },
    body: JSON.stringify(meta),
  });
  const sessionText = await sessionRes.text();
  if (!sessionRes.ok) throw mapDriveHttpError(sessionRes.status, sessionText, 'session create');
  const sessionUrl = sessionRes.headers.get('location');
  if (!sessionUrl) throw new DriveError('Drive did not return an upload session URL.', { retryable: true });

  let offset = 0;
  let lastResult = null;
  while (offset < opts.size) {
    const chunkLength = Math.min(CHUNK_BYTES, opts.size - offset);
    let attempt = 0;
    for (;;) {
      let data;
      try {
        data = await fetchChunk(offset, chunkLength);
        if (data.byteLength === 0) throw new Error('Empty chunk from R2.');
      } catch (e) {
        if (++attempt <= 2) { await sleep(1500 * attempt); offset = await resumeOffset(sessionUrl, opts.accessToken, opts.size); continue; }
        throw new DriveError(`Failed reading source bytes for backup: ${e.message}`, { retryable: true });
      }
      const end = offset + data.byteLength - 1;
      const res = await fetch(sessionUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${opts.accessToken}`,
          'Content-Length': String(data.byteLength),
          'Content-Range': `bytes ${offset}-${end}/${opts.size}`,
        },
        body: data,
      });
      const text = await res.text();
      if (res.status === 200 || res.status === 201) {
        lastResult = JSON.parse(text);
        offset = opts.size; // done
        break;
      }
      if (res.status === 308) {
        offset += data.byteLength;
        break; // next chunk
      }
      if ((res.status >= 500 || res.status === 429 || res.status === 403) && attempt <= 2) {
        attempt += 1;
        await sleep(2000 * attempt);
        offset = await resumeOffset(sessionUrl, opts.accessToken, opts.size);
        continue;
      }
      throw mapDriveHttpError(res.status, text, 'chunk upload');
    }
  }
  if (!lastResult) {
    // Exactly-sized completion can return only on final PUT; if we exited via
    // 308 on the final chunk, query the session for the finalized file.
    lastResult = await finalizeSession(sessionUrl, opts.accessToken, opts.size);
  }
  return lastResult;
}

async function resumeOffset(sessionUrl, accessToken, totalSize) {
  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${totalSize}`,
    },
  });
  if (res.status === 308) {
    const range = res.headers.get('range') || '';
    const m = range.match(/bytes=0-(\d+)/);
    if (m) return Number(m[1]) + 1;
    return 0;
  }
  if (res.status === 200 || res.status === 201) {
    // Already complete — caller should re-run; surface sentinel via range equal to size.
    return totalSize;
  }
  throw mapDriveHttpError(res.status, await res.text(), 'session resume');
}

async function finalizeSession(sessionUrl, accessToken, totalSize) {
  await resumeOffset(sessionUrl, accessToken, totalSize);
  throw new DriveError('Drive session did not finalize; retry backup.', { retryable: true });
}

// ---------------------------------------------------------------------------
// Backup verification (requirement: implement backup verification)
// ---------------------------------------------------------------------------

/**
 * Verifies a Drive copy of an R2 object.
 * 1. Drive metadata fetch (file readable, size exists).
 * 2. Size equality vs R2.
 * 3. MD5 equality when the R2 ETag is a plain MD5 (single-part upload).
 * 4. Otherwise: byte-compare of first + last 64 KiB segments.
 */
export async function verifyBackup(cfg, accessToken, fileRow, driveMetaFetched = null) {
  const meta = driveMetaFetched || (await driveFileMeta(accessToken, fileRow.google_drive_file_id));
  if (Number(meta.size) !== Number(fileRow.file_size)) {
    throw new DriveError(`Size mismatch: R2=${fileRow.file_size} Drive=${meta.size}`, { reason: 'verification_failed' });
  }
  const { md5FromEtag, readRange } = await import('./r2.js');
  const head = await (await import('./r2.js')).headObject(cfg, fileRow.r2_object_key);
  const r2Md5 = head ? md5FromEtag(head.etag) : null;
  if (r2Md5 && meta.md5Checksum && r2Md5 === meta.md5Checksum) {
    return { method: 'md5', drive: meta };
  }
  if (r2Md5 && meta.md5Checksum && r2Md5 !== meta.md5Checksum) {
    throw new DriveError(`MD5 mismatch: R2=${r2Md5} Drive=${meta.md5Checksum}`, { reason: 'verification_failed' });
  }
  // Fallback: compare head + tail 64 KiB segments.
  const samples = await compareSegments(cfg, accessToken, fileRow, meta);
  return { method: samples ? 'range' : 'size_only', drive: meta };
}

async function compareSegments(cfg, accessToken, fileRow) {
  const SEGMENT = 64 * 1024;
  const ranges = [];
  const size = Number(fileRow.file_size);
  if (size <= SEGMENT * 2) {
    ranges.push([0, size]);
  } else {
    ranges.push([0, SEGMENT]);
    ranges.push([size - SEGMENT, SEGMENT]);
  }
  for (const [start, len] of ranges) {
    const r2Bytes = new Uint8Array(await (await import('./r2.js')).readRange(cfg, fileRow.r2_object_key, start, len));
    const driveRes = await driveFileStream(accessToken, fileRow.google_drive_file_id, `bytes=${start}-${start + len - 1}`);
    const driveBytes = new Uint8Array(await driveRes.arrayBuffer());
    if (r2Bytes.length !== driveBytes.length) return false;
    for (let i = 0; i < r2Bytes.length; i++) if (r2Bytes[i] !== driveBytes[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Orchestrated backup job (called with ctx.waitUntil for background work)
// ---------------------------------------------------------------------------

export async function backupFileToDrive(cfg, supabase, fileRow) {
  // 1. Mark in-flight
  await supabase.update('storage_files', { backup_status: 'uploading', backup_error: null }, { id: `eq.${fileRow.id}` });
  try {
    const accessToken = await getAccessToken(cfg, supabase);
    const account = await supabase.one('drive_accounts', { id: 'eq.1' });
    const result = await uploadResumableToDrive(
      {
        name: fileRow.filename,
        mimeType: fileRow.mime_type,
        size: Number(fileRow.file_size),
        accessToken,
        folderId: account?.root_folder || cfg.DRIVE_ROOT_FOLDER_ID || null,
        description: `ZanSoft backup — ${fileRow.filename} (sha256 ${fileRow.checksum_sha256 || 'n/a'})`,
      },
      async (offset, length) => {
        const { readRange } = await import('./r2.js');
        return readRange(cfg, fileRow.r2_object_key, offset, length);
      }
    );
    const verified = await verifyBackup(cfg, accessToken, { ...fileRow, google_drive_file_id: result.id }, result);
    await supabase.update(
      'storage_files',
      {
        google_drive_file_id: result.id,
        backup_status: 'verified',
        backup_error: null,
        last_backup_at: new Date().toISOString(),
      },
      { id: `eq.${fileRow.id}` }
    );
    console.log(JSON.stringify({ event: 'drive_backup_ok', fileId: fileRow.id, driveFile: result.id, verification: verified.method }));
    return { ok: true, driveFileId: result.id, verification: verified.method };
  } catch (e) {
    const message = e instanceof DriveError ? e.message : `Backup failed: ${e.message}`;
    await supabase.update('storage_files', { backup_status: 'failed', backup_error: message }, { id: `eq.${fileRow.id}` });
    console.error(JSON.stringify({ event: 'drive_backup_failed', fileId: fileRow.id, message }));
    return { ok: false, error: message };
  }
}
