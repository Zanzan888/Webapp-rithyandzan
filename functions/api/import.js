/**
 * POST /api/import
 * Body: { url: string, apikey?: string }
 *
 * Fetches ONE application record from another database over HTTP and
 * normalizes it into the ZanSoft application shape so the admin editor
 * can auto-fill the "Add Application" form.
 *
 * Works with:
 *   - JSON APIs ({...} or [{...}], nested {data|result|app|item|attributes:…})
 *   - Supabase REST rows   (pass the anon key in `apikey`)
 *   - Firebase-style REST  (single object)
 *   - Plain HTML pages     (og:title / og:description / og:image fallback)
 *
 * Admin-only (same Supabase session check as /api/upload) and SSRF-guarded:
 * only public http(s) endpoints are reachable from this Function.
 */

export const onRequestPost = async ({ request, env }) => {
  const auth = await assertAdmin(env, request)
  if (!auth.ok) return err(auth.error, auth.status)

  let body = null
  try { body = await request.json() } catch { return err('Invalid JSON body', 400) }

  const rawUrl = String(body?.url ?? '').trim()
  if (!rawUrl) return err('Missing url', 400)
  const target = safeUrl(rawUrl)
  if (!target) return err('Blocked: only public http(s) URLs are allowed', 400)

  const headers = { accept: 'application/json, text/html;q=0.9, */*;q=0.8' }
  const key = String(body?.apikey ?? '').trim()
  if (key) { headers.apikey = key; headers.Authorization = `Bearer ${key}` }

  let res
  try {
    res = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.timeout(15000) })
  } catch (e) {
    return err(`Fetch failed: ${e.message}`, 502)
  }
  if (!res.ok) return err(`Source responded ${res.status} ${res.statusText ?? ''}`.trim(), 502)

  const text = await res.text()
  if (text.length > 5_000_000) return err('Source response too large (>5 MB)', 413)

  let row = null
  if (/^\s*[[{]/.test(text)) {
    try { row = unwrap(JSON.parse(text)) } catch { row = null }
  }
  if (!row && /<!doctype html|<html[\s>]/i.test(text)) row = fromHtml(text)

  if (!row || typeof row !== 'object') {
    return err('No application record found at that URL (JSON object expected)', 422)
  }

  return ok(normalize(row, target))
}

/* ---------------- normalization ---------------- */

function normalize(row, baseUrl) {
  const app = {}
  const matched = []

  const set = (field, aliases, transform) => {
    const v = pickDeep(row, aliases)
    if (v == null || v === '') return
    const t = transform ? transform(v, baseUrl) : v
    if (t == null || t === '') return
    app[field] = t
    matched.push(field)
  }

  const text = (v) => cleanText(v)
  set('name', ['name', 'title', 'app_name', 'appname', 'app_title', 'product_name', 'display_name'], text)
  set('description', ['description', 'short_description', 'summary', 'desc', 'excerpt', 'tagline', 'intro'], text)
  set('long_description', ['long_description', 'details', 'content', 'body', 'full_description', 'about', 'overview'], text)
  set('ver', ['ver', 'version', 'app_version', 'appversion', 'latest_version'], text)
  set('size', ['size', 'file_size', 'filesize', 'size_bytes', 'bytes'], parseSize)
  set('os', ['os', 'platform', 'supported_os', 'compatibility'], text)
  set('publisher', ['publisher', 'developer', 'company', 'author', 'vendor', 'creator', 'studio'], text)
  set('publisher_url', ['publisher_url', 'developer_url', 'author_url', 'vendor_url'], cleanUrl)
  set('official_url', ['official_url', 'official_website', 'homepage', 'site_url', 'product_url', 'website'], cleanUrl)
  set('license', ['license', 'licence'], text)
  set('icon_url', ['icon_url', 'icon', 'logo', 'logo_url', 'image', 'image_url', 'thumbnail', 'thumb', 'cover'], cleanUrl)
  set('category', ['category', 'category_slug', 'category_name', 'cat', 'categories'],
    (v) => cleanText(typeof v === 'object' ? (v.slug ?? v.name) : v))

  const links = extractLinks(row, baseUrl)

  // Plain `url` key at the top level: an installer file becomes a mirror,
  // anything else is treated as the official page.
  const flatUrl = typeof row.url === 'string' ? row.url : null
  if (flatUrl) {
    if (/\.(exe|msi|zip|7z)(\?|#|$)/i.test(flatUrl)) {
      const u = cleanUrl(flatUrl, baseUrl)
      if (u && !links.some(x => x.url === u)) {
        links.unshift({ url: u, label: 'Download', type: 'external' })
        if (!matched.includes('links')) matched.push('links')
      }
    } else if (!app.official_url) {
      const u = cleanUrl(flatUrl, baseUrl)
      if (u) { app.official_url = u; matched.push('official_url') }
    }
  }

  return {
    app,
    links,
    screenshots: extractShots(row, baseUrl),
    matched
  }
}

/** BFS through one nesting level so {attributes:{name}} / {meta:{title}} still resolve. */
function pickDeep(obj, aliases) {
  if (!obj || typeof obj !== 'object') return null
  for (const a of aliases) {
    if (obj[a] != null && obj[a] !== '') return obj[a]
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const a of aliases) {
        if (v[a] != null && v[a] !== '') return v[a]
      }
    }
  }
  return null
}

function extractLinks(row, baseUrl) {
  const out = []
  const push = (u, label) => {
    const url = cleanUrl(u, baseUrl)
    if (!url || !/^https?:/.test(url) || out.length >= 10) return
    if (out.some(x => x.url === url)) return
    out.push({ url, label: cleanText(label) ?? null, type: 'external' })
  }
  const single = pickDeep(row, ['download_url', 'file_url', 'installer_url', 'direct_url', 'dl'])
  if (single) push(single, 'Download')
  const many = pickArray(row, ['download_links', 'download_urls', 'links', 'mirrors', 'files', 'downloads'])
  if (many) {
    for (const item of many) {
      if (typeof item === 'string') push(item)
      else if (item && typeof item === 'object') push(item.url ?? item.href ?? item.link, item.label ?? item.name)
    }
  }
  return out
}

function extractShots(row, baseUrl) {
  const arr = pickArray(row, ['screenshots', 'images', 'gallery', 'shots', 'previews', 'screen_shots'])
  if (!arr) return []
  const out = []
  for (const item of arr) {
    const u = cleanUrl(item?.url ?? item?.image ?? item, baseUrl)
    if (u && /^https?:/.test(u) && !out.includes(u)) out.push(u)
    if (out.length >= 12) break
  }
  return out
}

/** First alias resolving to an array wins — a numeric "downloads" counter
 *  must not shadow the real link list under "download_links". */
function pickArray(obj, aliases) {
  if (!obj || typeof obj !== 'object') return null
  for (const a of aliases) {
    if (Array.isArray(obj[a])) return obj[a]
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const a of aliases) {
        if (Array.isArray(v[a])) return v[a]
      }
    }
  }
  return null
}

/** {rows:[{...}]} / {data:[...]} / [{...}] / {app:{...}} → the record object. */
function unwrap(json, depth = 0) {
  if (Array.isArray(json)) return json.length && depth < 3 ? unwrap(json[0], depth + 1) : null
  if (!json || typeof json !== 'object') return null
  if (depth >= 3) return json
  for (const k of ['data', 'result', 'results', 'app', 'application', 'item', 'record', 'rows', 'fields', 'attributes']) {
    const v = json[k]
    if (v != null && typeof v === 'object') return unwrap(v, depth + 1)
  }
  return json
}

/** Last resort for non-JSON sources: OpenGraph/meta tags. */
function fromHtml(html) {
  const meta = (prop) => {
    const p = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}:?["'][^>]*content=["']([^"']+)["']`, 'i'))
      ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${p}:?["']`, 'i'))
    return m?.[1] ?? null
  }
  const title = meta('og:title') ?? html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? null
  if (title == null && !meta('og:description') && !meta('og:image')) return null
  return {
    title,
    description: meta('description') ?? meta('og:description'),
    image: meta('og:image'),
    url: meta('og:url')
  }
}

/* ---------------- helpers ---------------- */

const cleanText = (v) => {
  if (v == null || typeof v === 'object') return null
  const s = String(v)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
  return s || null
}

const cleanUrl = (v, base) => {
  const s = cleanText(v)
  if (!s) return null
  try { return new URL(s, base).toString() } catch { return null }
}

/** "45.6 MB" | "1,4 GB" | 24500000 → bytes (unitless small numbers assumed MB). */
function parseSize(v) {
  if (v == null || v === '') return null
  if (typeof v === 'object') { v = v.bytes ?? v.size ?? v.value ?? null; if (v == null) return null }
  if (typeof v === 'number' && Number.isFinite(v)) return v >= 1000 ? Math.round(v) : null
  const m = String(v).trim().toLowerCase().match(/^([\d.,]+)\s*(b|kb|mb|gb|tb)?$/)
  if (!m) return null
  const n = parseFloat(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) return null
  if (!m[2]) return n >= 1000 ? Math.round(n) : Math.round(n * 1024 ** 2)
  return Math.round(n * { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[m[2]])
}

/** Public http(s) URLs only — blocks localhost/private-range SSRF targets. */
function safeUrl(raw) {
  let u
  try { u = new URL(raw) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const h = u.hostname.toLowerCase()
  if (
    h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
    h.endsWith('.internal') || h === '0.0.0.0' || h === '::1' || h === '[::1]'
  ) return null
  const ip = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ip) {
    const [a, b] = [+ip[1], +ip[2]]
    const privateRange =
      a === 0 || a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    if (privateRange) return null
  }
  return u
}

const ok = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } })
const err = (error, status) => ok({ error }, status)

/** Accepts either secret naming — SUPABASE_SERVICE_ROLE_KEY (Supabase convention) or SUPABASE_SERVICE_KEY. */
const serviceKey = (env) => env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY

/** Same admin gate as /api/upload: Supabase session token + profiles.role = 'admin'. */
async function assertAdmin(env, request) {
  if (!env.SUPABASE_URL || !serviceKey(env)) {
    return { ok: false, status: 503, error: 'Server auth is not configured (SUPABASE_URL / service key missing in env)' }
  }
  const header = request.headers.get('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) return { ok: false, status: 401, error: 'Sign in as an admin before importing' }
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
    if (role !== 'admin') return { ok: false, status: 403, error: 'Admin role required' }
    return { ok: true, uid: user.id }
  } catch {
    return { ok: false, status: 502, error: 'Could not verify the admin session' }
  }
}
