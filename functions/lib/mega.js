/**
 * Mega public-file proxy for Cloudflare Pages Functions.
 *
 * The visitor never sees mega.nz: this module asks Mega's API for a temporary
 * download URL, decrypts the AES-128-CTR file stream in-flight with Web Crypto
 * and returns a Response the browser saves as an attachment.
 *
 * The 32-byte Mega link key is split in two halves:
 *   AES key = first 16 bytes XOR second 16 bytes
 *   nonce   = bytes 16..24 (the low 8 bytes of the CTR counter block)
 * File attributes (`at`) are AES-128-CBC encrypted with the same AES key and
 * a zero IV — decrypted here only to recover the real filename.
 *
 * This file exports no route handlers; it is imported by api/download.js.
 */

import aesjs from 'aes-js'

const MEGA_API = 'https://g.api.mega.co.nz/cs'

const MIME = {
  exe: 'application/vnd.microsoft.portable-executable',
  msi: 'application/x-msi',
  zip: 'application/zip',
  '7z': 'application/x-7z-compressed'
}

/**
 * Parse the common public Mega file link formats:
 *   https://mega.nz/file/<id>#<key>
 *   https://mega.nz/embed/<id>#<key>
 *   https://mega.nz/#!<id>!<key>
 */
export function parseMegaLink(raw) {
  const s = String(raw ?? '')
  if (!/mega\.(?:nz|co\.nz)\//i.test(s)) return null

  let m = s.match(/#!([A-Za-z0-9_-]+)!([A-Za-z0-9_-]+)/)
  if (m) return { id: m[1], key: m[2] }

  m = s.match(/\/(?:file|embed)\/([A-Za-z0-9_-]+)[#!]([A-Za-z0-9_-]+)/)
  if (m) return { id: m[1], key: m[2] }

  return null
}

function decodeBase64Url(input) {
  const b64 = String(input).replace(/-/g, '+').replace(/_/g, '/')
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** @returns {{ key: Uint8Array, nonce: Uint8Array }} */
function deriveMegaKey(keyString) {
  const raw = decodeBase64Url(keyString)
  if (raw.length !== 32) throw new Error('Invalid Mega link key')

  const key = new Uint8Array(16)
  for (let i = 0; i < 16; i++) key[i] = raw[i] ^ raw[i + 16]

  return { key, nonce: raw.subarray(16, 24) }
}

/** Decrypt Mega's `at` attributes blob to read the original filename. */
function readAttributes(at, key) {
  if (!at) return null
  try {
    const cipher = decodeBase64Url(at)
    if (!cipher.length || cipher.length % 16) return null

    const cbc = new aesjs.ModeOfOperation.cbc(key, new Uint8Array(16))
    const plain = cbc.decrypt(cipher)
    if (plain[0] !== 0x4d || plain[1] !== 0x45 || plain[2] !== 0x47 || plain[3] !== 0x41) return null

    const json = new TextDecoder().decode(plain.subarray(4)).replace(/\0+$/, '')
    return JSON.parse(json)
  } catch {
    return null
  }
}

async function fetchMegaInfo(fileId) {
  const res = await fetch(`${MEGA_API}?id=${Date.now()}&n=${encodeURIComponent(fileId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ a: 'g', g: 1, p: fileId }])
  })

  if (!res.ok) throw new Error(`Mega API returned HTTP ${res.status}`)
  const data = await res.json().catch(() => null)
  const info = Array.isArray(data) ? data[0] : data

  if (!info) throw new Error('Mega returned an empty response')
  if (info.e) throw new Error(megaErrorMessage(info.e))
  if (!info.g) throw new Error('Mega did not return a download URL')

  return info
}

function megaErrorMessage(code) {
  switch (Number(code)) {
    case -3:  return 'Mega is busy right now — try again in a moment.'
    case -4:  return 'Mega denied access to this file.'
    case -9:  return 'Mega file not found — the link may have been deleted.'
    case -16: return 'The Mega account that owns this file is blocked.'
    case -17: return 'Mega transfer quota exceeded — try again later.'
    case -18: return 'The Mega file is temporarily unavailable.'
    default:  return `Mega error ${code}`
  }
}

/** Parse a single-range `Range` header. Returns null when absent/unsupported. */
function parseRange(header, size) {
  if (!header || !size) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!m) return null

  let start
  let end

  if (m[1] === '') {
    // suffix range: the last N bytes
    const n = Number(m[2])
    if (!Number.isFinite(n) || n <= 0) return null
    start = Math.max(size - n, 0)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Number(m[2])
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start > end || start >= size) return { invalid: true }

  return { start, end: Math.min(end, size - 1) }
}

const counterBlock = (nonce, block) => {
  const counter = new Uint8Array(16)
  counter.set(nonce, 0)
  new DataView(counter.buffer).setBigUint64(8, BigInt(block), false)
  return counter
}

/**
 * Decrypt the upstream AES-CTR body. `startBlock` is the file block index of
 * the first upstream byte; `skip` drops unaligned bytes; `limit` caps output.
 */
function decryptStream(body, keyBytes, nonce, { startBlock, skip, limit }) {
  let block = BigInt(startBlock)
  let pending = new Uint8Array(0)
  let skipped = 0
  let sent = 0
  let keyPromise = null

  const importKey = () => {
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['decrypt'])
    }
    return keyPromise
  }

  const emit = (controller, plain) => {
    let offset = 0

    if (skipped < skip) {
      const drop = Math.min(skip - skipped, plain.length)
      skipped += drop
      offset += drop
    }

    if (offset >= plain.length || sent >= limit) return

    const take = Math.min(limit - sent, plain.length - offset)
    controller.enqueue(plain.subarray(offset, offset + take))
    sent += take
  }

  return body.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      const merged = new Uint8Array(pending.length + chunk.length)
      merged.set(pending)
      merged.set(chunk, pending.length)
      pending = merged

      const complete = pending.length - (pending.length % 16)
      if (complete === 0) return

      const cipher = pending.subarray(0, complete)
      pending = pending.slice(complete)

      const plain = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-CTR', counter: counterBlock(nonce, block), length: 64 },
        await importKey(),
        cipher
      ))

      block += BigInt(complete / 16)
      emit(controller, plain)
    },

    async flush(controller) {
      if (pending.length === 0 || sent >= limit) return

      const plain = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-CTR', counter: counterBlock(nonce, block), length: 64 },
        await importKey(),
        pending
      ))

      pending = new Uint8Array(0)
      emit(controller, plain)
    }
  }))
}

const sanitizeName = (name) =>
  String(name || 'download.bin')
    .replace(/[\\/*?"<>|\r\n]+/g, '_')
    .trim()
    .slice(0, 120) || 'download.bin'

/** RFC 5987 disposition so non-ASCII filenames still work in every browser. */
function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_')
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

const fileExt = (name) => (name.split('.').pop() ?? '').toLowerCase()

const jsonResponse = (data, status) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  }
})

/**
 * Build a streaming download Response for a `download_links` row with
 * type="mega". `fallbackName` is used if attributes cannot be decrypted.
 */
export async function megaDownloadResponse({ request, link, fallbackName }) {
  const parsed = parseMegaLink(link?.url)
  if (!parsed) return jsonResponse({ error: 'Invalid Mega link' }, 400)

  let key
  try {
    key = deriveMegaKey(parsed.key)
  } catch (err) {
    return jsonResponse({ error: err.message }, 400)
  }

  let info
  try {
    info = await fetchMegaInfo(parsed.id)
  } catch (err) {
    return jsonResponse({ error: err.message }, 502)
  }

  const size = Number(info.s) || null
  const range = parseRange(request.headers.get('range'), size)

  if (range?.invalid) {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${size}`,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      }
    })
  }

  const start = range?.start ?? 0
  const end = range?.end ?? (size ? size - 1 : null)
  const limit = end == null ? Infinity : end - start + 1
  const alignedStart = start - (start % 16)

  const upstreamHeaders = {}
  if (range) upstreamHeaders.Range = `bytes=${alignedStart}-${end}`

  // Mega's API returns http:// URLs; its storage servers also answer HTTPS.
  const httpsUrl = String(info.g).replace(/^http:\/\//i, 'https://')

  let upstream
  try {
    upstream = await fetch(httpsUrl, { headers: upstreamHeaders })
    if (!upstream.ok && httpsUrl !== info.g) {
      upstream = await fetch(info.g, { headers: upstreamHeaders })
    }
  } catch {
    return jsonResponse({ error: 'Could not reach Mega storage' }, 502)
  }

  if (!upstream.ok || !upstream.body) {
    return jsonResponse({ error: `Mega storage returned HTTP ${upstream.status}` }, 502)
  }

  // Mega normally honours the aligned Range request. Fall back to byte 0 if
  // it ignored the header (rare) so decryption still starts at the right block.
  let bodyStart = 0
  if (range) {
    const contentRange = upstream.headers.get('content-range')
    const m = contentRange && /^bytes (\d+)-/.exec(contentRange)
    if (m) bodyStart = Number(m[1])
  }

  const attrs = readAttributes(info.at, key.key)
  const filename = sanitizeName(attrs?.n ?? link?.filename ?? fallbackName)
  const mime = MIME[fileExt(filename)] ?? 'application/octet-stream'

  const headers = new Headers({
    'Content-Type': mime,
    'Content-Disposition': contentDisposition(filename),
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range'
  })

  if (size) {
    if (range) {
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
      headers.set('Content-Length', String(end - start + 1))
    } else {
      headers.set('Content-Length', String(size))
    }
  }

  const body = decryptStream(upstream.body, key.key, key.nonce, {
    startBlock: Math.floor(bodyStart / 16),
    skip: start - bodyStart,
    limit
  })

  return new Response(body, { status: range ? 206 : 200, headers })
}
