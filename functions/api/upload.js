/**
 * PUT /api/upload?app=<id>&filename=<name>&backup=0|1
 *
 * Streams the request body into Cloudflare R2, optionally mirrors it to
 * Google Drive, then records a storage_files row + a download_link mirror
 * (type r2). Server-side only: R2 & Drive credentials never leave here.
 *
 * Env vars:
 *   R2_BUCKET               – R2 binding
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY  (presign mode)
 *   GDRIVE_REFRESH_TOKEN, GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET
 *   GDRIVE_FOLDER_ID        (optional destination folder)
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY (service key — server only!)
 *
 * NOTE: single-request streaming is best for files < ~90 MB.
 * For very large installers use the presigned PUT mode (large=1 → returns
 * a signed URL to upload straight to R2).
 */
export const onRequestPut = async ({ request, env }) => {
  const url = new URL(request.url)
  const p = url.searchParams

  // Admin-only: verify the caller's Supabase session BEFORE buffering the
  // body — this endpoint must never be usable anonymously (it writes to
  // R2, Drive and the database).
  const auth = await assertAdmin(env, request)
  if (!auth.ok) return err(auth.error, auth.status)

  const appId = p.get('app')
  const backup = p.get('backup') === '1'

  // App ids are digits only — prevents path traversal inside object keys
  // (e.g. app=../../) for both the R2 put and the presign flow.
  if (!appId || !/^\d+$/.test(appId)) return err('Missing or invalid app id', 400)
  const buffer = await request.arrayBuffer()
  if (!buffer || !buffer.byteLength) return err('Empty body', 400)
  if (!env.R2_BUCKET) return err('R2 is not bound to this deployment', 503)

  const filename = sanitizeName(p.get('filename') || 'installer.bin')
  if (!/\.(exe|msi|zip|7z)$/i.test(filename)) return err('Only .exe/.msi/.zip/.7z are allowed', 415)
  const mime = p.get('mime') || request.headers.get('content-type') || 'application/octet-stream'

  // Optional presigned-PUT flow for very large files
  if (p.get('large') === '1') {
    const key = `apps/${appId}/${filename}`
    const signed = await presignR2(env, key, mime)
    if (!signed) return err('R2 S3 credentials are not configured', 503)
    return ok({ large: true, upload_url: signed, key })
  }

  // 1) Upload to R2 (primary)
  const key = `apps/${appId}/${filename}`
  try {
    await env.R2_BUCKET.put(key, buffer, {
      httpMetadata: {
        contentType: mime,
        cacheControl: 'public, max-age=86400'
      },
      customMetadata: { uploaded: new Date().toISOString() }
    })
  } catch (e) {
    return err(`R2 upload failed: ${e.message}`, 502)
  }

  // 2) Optional Google Drive backup
  let gdriveFileId = null
  let backupStatus = 'none'
  if (backup) {
    try {
      gdriveFileId = await driveUpload(env, buffer, filename, mime)
      backupStatus = gdriveFileId ? 'synced' : 'failed'
    } catch {
      backupStatus = 'failed'
    }
  }

  // 3) Record in storage_files + mirror in download_links
  const record = await recordFile(env, {
    application_id: Number(appId),
    filename,
    file_size: buffer.byteLength,
    mime_type: mime,
    r2_object_key: key,
    google_drive_file_id: gdriveFileId,
    primary_storage: 'r2',
    backup_status: backupStatus
  })

  return ok({
    key, filename, size: buffer.byteLength,
    backup_status: backupStatus, gdrive_file_id: gdriveFileId,
    recorded: record.ok
  })
}

async function driveUpload(env, buffer, filename, mime) {
  const token = await tokenFor(env)
  if (!token || !env.GDRIVE_FOLDER_ID) return null
  const boundary = 'zs' + Math.random().toString(36).slice(2)
  const pre = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name: filename, parents: [env.GDRIVE_FOLDER_ID] }) + '\r\n\r\n'
  const tail = `\r\n--${boundary}--`
  const preBytes = strBytes(pre)
  const fileBytes = new Uint8Array(buffer)
  const tailBytes = strBytes(tail)
  const body = new Uint8Array(preBytes.length + fileBytes.length + tailBytes.length)
  body.set(preBytes, 0)
  body.set(fileBytes, preBytes.length)
  body.set(tailBytes, preBytes.length + fileBytes.length)
  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    }
  )
  if (!res.ok) return null
  const data = await res.json()
  return data.id ?? null
}

function strBytes(s) { return new TextEncoder().encode(s) }

async function tokenFor(env) {
  if (!env.GDRIVE_REFRESH_TOKEN || !env.GDRIVE_CLIENT_ID || !env.GDRIVE_CLIENT_SECRET) return null
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GDRIVE_CLIENT_ID, client_secret: env.GDRIVE_CLIENT_SECRET,
      refresh_token: env.GDRIVE_REFRESH_TOKEN, grant_type: 'refresh_token'
    })
  })
  if (!res.ok) return null
  return (await res.json()).access_token
}

async function presignR2(env, key, mime) {
  try {
    const { AwsClient } = await import('aws4fetch')
    const client = new AwsClient({
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      region: 'auto',
      service: 's3'
    })
    const bucket = env.R2_BUCKET_NAME
    if (!bucket || !env.R2_ACCOUNT_ID) return null
    const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${bucket}/${key}`)
    url.searchParams.set('X-Amz-Expires', '900')
    const signed = await client.sign(new Request(url, { method: 'PUT' }), { aws: { signQuery: true } })
    return signed.url
  } catch {
    return null
  }
}

async function recordFile(env, payload) {
  const sk = serviceKey(env)
  if (!env.SUPABASE_URL || !sk) return { ok: false }
  const headers = {
    apikey: sk,
    Authorization: `Bearer ${sk}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  }
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/storage_files`, {
    method: 'POST', headers, body: JSON.stringify(payload)
  })
  const row = await res.json().catch(() => null)
  const fileId = row?.[0]?.id
  const linkOk = Boolean(fileId) && (await fetch(`${env.SUPABASE_URL}/rest/v1/download_links`, {
    method: 'POST', headers,
    body: JSON.stringify([{
      application_id: payload.application_id,
      label: `ZanSoft Cloud (${payload.backup_status === 'synced' ? '+Drive' : 'R2'})`,
      url: `/api/download?file=${encodeURIComponent(payload.r2_object_key)}`,
      type: 'r2',
      sort: -1,
      filename: payload.filename,
      file_size: payload.file_size,
      storage_file_id: fileId
    }])
  })).ok
  return { ok: res.ok && linkOk }
}

const ok = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } })
const err = (error, status) => ok({ error }, status)
function sanitizeName(n) { return String(n).replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 140) }

/** Accepts either secret naming — SUPABASE_SERVICE_ROLE_KEY (Supabase convention) or SUPABASE_SERVICE_KEY. */
const serviceKey = (env) => env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY

/**
 * Admin gate: validates the Supabase access token sent by the dashboard
 * (Authorization: Bearer <jwt>) and confirms the profile role is 'admin'.
 * Runs server-side only; the anon key never grants these rights.
 */
async function assertAdmin(env, request) {
  if (!env.SUPABASE_URL || !serviceKey(env)) {
    return { ok: false, status: 503, error: 'Server auth is not configured (SUPABASE_URL / service key missing in env)' }
  }
  const header = request.headers.get('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return { ok: false, status: 401, error: 'Sign in as an admin before uploading' }
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: serviceKey(env), Authorization: `Bearer ${token}` }
    })
    if (!res.ok) return { ok: false, status: 401, error: 'Session expired — sign in again' }
    const user = await res.json().catch(() => null)
    if (!user?.id) return { ok: false, status: 401, error: 'Invalid session' }
    const pr = await fetch(
      `${env.SUPABASE_URL}/rest/v1/profiles?select=role&id=eq.${encodeURIComponent(user.id)}`,
      { headers: { apikey: serviceKey(env), Authorization: `Bearer ${serviceKey(env)}` } }
    )
    const role = (await pr.json().catch(() => []))?.[0]?.role
    if (role !== 'admin') return { ok: false, status: 403, error: 'Admin role required to upload files' }
    return { ok: true, uid: user.id }
  } catch {
    return { ok: false, status: 502, error: 'Could not verify the admin session' }
  }
}
