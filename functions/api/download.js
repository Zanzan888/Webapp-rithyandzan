/**
 * GET /api/download?file=<r2_key>     → streams the file from R2 with
 *                                       Content-Disposition: attachment.
 *                                       Supports Range requests (resume).
 * GET /api/download?link=<download_links.id>[&probe=1]
 *                                     → resolves the link row, picks the
 *                                       right provider:
 *    type=r2     → stream from R2 (never a landing page)
 *    type=gdrive → fetch bytes from Drive API (token via server env) and
 *                  re-stream with attachment header — the visitor never
 *                  touches a Drive preview/confirm page.
 *    type=mega   → fetch + decrypt the Mega AES-CTR stream and re-serve it
 *                  with an attachment header, so visitors never see mega.nz.
 *    type=external→ 302 redirect to the external mirror (domain was shown
 *                  in the interstitial).
 * GET /api/download?app=<id>&l=<linkId> → same, resolving via app + link id.
 *
 * Env vars (Cloudflare Pages project settings):
 *   R2_BUCKET            – binding to your R2 bucket
 *   GDRIVE_REFRESH_TOKEN – OAuth2 refresh token (Drive scope, server only)
 *   GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET
 */

import { megaDownloadResponse } from '../lib/mega.js'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range'
}

const MIME = {
  exe: 'application/vnd.microsoft.portable-executable',
  msi: 'application/x-msi',
  zip: 'application/zip',
  '7z': 'application/x-7z-compressed'
}

export const onRequestGet = async ({ request, env }) => {
  const url = new URL(request.url)
  const p = url.searchParams

  try {
    // ?probe=1 → availability check for admin "test download"
    if (p.get('probe')) {
      const key = p.get('file')
      const okKey = key && /^apps\//.test(key) && !key.includes('..')
      const obj = okKey && env.R2_BUCKET ? await env.R2_BUCKET.head(key) : null
      return json({ ok: Boolean(obj), size: obj?.size ?? null }, obj ? 200 : 404)
    }

    // Resolve the source link. Query params are validated (digits only for
    // ids, keys restricted to apps/) so they can never inject PostgREST
    // operators or reach objects outside the apps/ prefix.
    const num = (v) => /^\d+$/.test(v ?? '')
    let link = null
    const fileParam = p.get('file') ?? ''
    if (fileParam) {
      if (/^apps\//.test(fileParam) && !fileParam.includes('..')) {
        link = { type: 'r2', r2_object_key: fileParam, label: 'Primary' }
      } else {
        return json({ error: 'Invalid file key' }, 400)
      }
    } else if (p.get('link') && env.SUPABASE_URL && serviceKey(env)) {
      if (!num(p.get('link'))) return json({ error: 'Invalid link id' }, 400)
      link = await fetchLink(env, eq('id', p.get('link')))
    } else if (p.get('app') && p.get('l') && env.SUPABASE_URL && serviceKey(env)) {
      if (!num(p.get('app')) || !num(p.get('l'))) return json({ error: 'Invalid download link' }, 400)
      link = await fetchLink(env, `app_id=eq.${p.get('app')}&id=eq.${p.get('l')}`)
    }
    if (!link) return json({ error: 'Download link not found' }, 404)

    if (link.type === 'external' || p.get('redirect') === '1') {
      // Only genuine http(s) URLs — a relative/invalid URL must not 500 or
      // bounce the visitor somewhere unexpected.
      let dest = null
      try { dest = new URL(link.url ?? '', url.origin) } catch { /* handled below */ }
      if (!dest || (dest.protocol !== 'http:' && dest.protocol !== 'https:')) {
        return json({ error: 'Mirror URL is not a valid http(s) link' }, 400)
      }
      return Response.redirect(dest.toString(), 302)
    }

    if (link.type === 'gdrive') {
      return streamGDrive(env, request, link)
    }

    if (link.type === 'mega') {
      return megaDownloadResponse({ request, link, fallbackName: p.get('f') ?? '' })
    }

    // Default: R2
    return streamR2(env, request, link)
  } catch (err) {
    return json({ error: err.message ?? 'Download failed' }, 500)
  }
}

async function streamR2(env, request, link) {
  const key = link.r2_object_key
  if (!key || !env.R2_BUCKET) return json({ error: 'File storage is not available' }, 503)
  const obj = await env.R2_BUCKET.get(key, {
    range: request.headers.get('range') ?? undefined,
    onlyIf: undefined
  })
  if (!obj) return json({ error: 'File missing from storage' }, 404)

  const filename = link.filename ?? key.split('/').pop()
  const mime = MIME[ext(filename)] ?? 'application/octet-stream'
  const headers = new Headers(cors)
  headers.set('Content-Type', mime)
  headers.set('Content-Disposition', `attachment; filename="${sanitize(filename)}"`)
  headers.set('Cache-Control', 'public, max-age=86400')
  headers.set('Accept-Ranges', 'bytes')
  writeRange(obj, headers)

  return new Response(obj.body, { status: obj.range ? 206 : 200, headers })
}

/** Full-size Content-Length, or partial Content-Range for resume support. */
function writeRange(obj, headers) {
  if (obj.range && obj.size) {
    const { offset, length } = obj.range
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`)
    headers.set('Content-Length', String(length))
  } else if (obj.size) {
    headers.set('Content-Length', String(obj.size))
  }
}

async function streamGDrive(env, request, link) {
  const token = await driveAccessToken(env)
  if (!token) return json({ error: 'Google Drive is not configured (server env)' }, 503)

  const driveId = link.google_drive_file_id
  const file = await fetch(
    `https://www.googleapis.com/drive/v3/files/${driveId}?alt=media&acknowledgeAbuse=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  )
  if (!file.ok) {
    return json({ error: `Drive error ${file.status} — file may be missing, quota-limited or not shared with the service account.` }, 502)
  }
  const filename = link.filename ?? 'download.bin'
  const headers = new Headers(cors)
  headers.set('Content-Type', MIME[ext(filename)] ?? file.headers.get('content-type') ?? 'application/octet-stream')
  headers.set('Content-Disposition', `attachment; filename="${sanitize(filename)}"`)
  if (file.headers.get('content-length')) headers.set('Content-Length', file.headers.get('content-length'))
  headers.set('Cache-Control', 'no-store')
  return new Response(file.body, { status: 200, headers })
}

async function driveAccessToken(env) {
  if (!env.GDRIVE_REFRESH_TOKEN || !env.GDRIVE_CLIENT_ID || !env.GDRIVE_CLIENT_SECRET) return null
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GDRIVE_CLIENT_ID,
      client_secret: env.GDRIVE_CLIENT_SECRET,
      refresh_token: env.GDRIVE_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  })
  if (!res.ok) return null
  const data = await res.json()
  return data.access_token ?? null
}

/** Fetch one download_links row via the Supabase REST API using the service key (server-only). */
async function fetchLink(env, qs) {
  const sk = serviceKey(env)
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/download_links?select=*&${qs}`, {
    headers: { apikey: sk, Authorization: `Bearer ${sk}` }
  })
  if (!res.ok) return null
  const rows = await res.json()
  const row = rows?.[0]
  if (!row) return null
  // Normalize: storage_files rows can be exposed through download_links.storage_file_id
  if (row.type !== 'external' && !row.r2_object_key && row.storage_file_id && env.SUPABASE_URL) {
    const f = await fetch(`${env.SUPABASE_URL}/rest/v1/storage_files?select=*&id=eq.${row.storage_file_id}`, {
      headers: { apikey: sk, Authorization: `Bearer ${sk}` }
    })
    if (f.ok) { const fr = (await f.json())?.[0]; if (fr) Object.assign(row, fr) }
  }
  return row
}

const eq = (col, val) => `${col}=eq.${val}`
/** Accepts either secret naming — SUPABASE_SERVICE_ROLE_KEY (Supabase convention) or SUPABASE_SERVICE_KEY. */
const serviceKey = (env) => env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY
const ext = (n) => (n.split('.').pop() ?? '').toLowerCase()
const sanitize = (n) => n.replace(/[\\/*?"<>|\r\n]+/g, '_').slice(0, 120)
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', ...cors }
})
