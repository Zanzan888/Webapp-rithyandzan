// ★ DIRECT DOWNLOAD CORE ★
// GET /api/dl/<fileId> — the only URL a visitor ever clicks.
//
// Behaviour:
//  1. Cloudflare R2 (primary): issues a fresh, short-lived, signed download
//     URL and answers 302 — the browser starts downloading the real
//     installer IMMEDIATELY. No interstitials, no file-hosting pages.
//  2. Google Drive (declared primary only): streams the bytes through an
//     authorized API proxy — visitors are never redirected to drive.google.com
//     and Drive credentials never leave the server.
//  3. Every click is recorded in download_events (we can see traffic/health).
//
// Unpublished, quarantined or missing files return a plain 404 (no leaks).

import { guard, html, rateLimit, clientIP, clientCountry, clientUA, ApiError } from '../../lib/http.js';
import { getConfig } from '../../lib/env.js';
import { newSupabase } from '../../lib/supabase.js';
import { contentDisposition } from '../../lib/validate.js';

export const onRequestGet = guard(async (ctx) => {
  const { params, env, request, waitUntil } = ctx;
  rateLimit(request, 'dl', getConfig(env).DL_RATE_PER_MIN);
  const cfg = getConfig(env);
  const supa = newSupabase(cfg);

  const fileRow = await supa.one('storage_files', { id: `eq.${params.id}` });
  const notAvailable = !fileRow || !fileRow.application_id;
  let appRow = null;
  if (!notAvailable) {
    appRow = await supa.one('applications', { id: `eq.${fileRow.application_id}` });
  }
  if (notAvailable || fileRow.status !== 'published' || !appRow || !appRow.published) {
    return html('This download is not available yet. Please try again later.', 404);
  }

  // Decide the delivery source with a safe fallback chain.
  const useR2 = fileRow.primary_storage === 'cloudflare_r2' || fileRow.stored_r2;
  if (useR2 && fileRow.r2_object_key && cfg.DOWNLOAD_MODE === 'domain') {
    return domainRedirect(cfg, fileRow, ctx, supa);
  }
  if (useR2 && fileRow.r2_object_key) {
    const { presignGetDownload } = await import('../../lib/r2.js');
    const target = await presignGetDownload(cfg, fileRow.r2_object_key, cfg.DOWNLOAD_URL_TTL);
    waitUntil(recordDownload(supa, fileRow.id, 'redirect_r2', clientIP(request), clientCountry(request), clientUA(request)));
    return new Response(null, {
      status: 302,
      headers: {
        Location: target,
        'Cache-Control': 'no-store',
        'X-Zansoft-Delivery': 'cloudflare-r2',
      },
    });
  }
  if (fileRow.google_drive_file_id && fileRow.primary_storage === 'google_drive') {
    return driveProxy(cfg, supa, fileRow, ctx);
  }
  return html('This download is temporarily unavailable (storage issue). Please try again later.', 503);
});

/** 302 to the bucket's public custom download domain (CDN-cacheable mode). */
async function domainRedirect(cfg, fileRow, ctx, supa) {
  const { publicDomainUrl } = await import('../../lib/r2.js');
  const target = publicDomainUrl(cfg, fileRow.r2_object_key);
  ctx.waitUntil(recordDownload(supa, fileRow.id, 'redirect_r2', clientIP(ctx.request), clientCountry(ctx.request), clientUA(ctx.request)));
  return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'no-store', 'X-Zansoft-Delivery': 'cloudflare-r2' } });
}

/** Authorized backend proxy: streams Drive bytes as an attachment download. */
async function driveProxy(cfg, supa, fileRow, ctx) {
  try {
    const driveLib = await import('../../lib/drive.js');
    const accessToken = await driveLib.getAccessToken(cfg, supa);
    const range = ctx.request.headers.get('range') || '';
    const upstream = await driveLib.driveFileStream(accessToken, fileRow.google_drive_file_id, range);
    ctx.waitUntil(recordDownload(supa, fileRow.id, 'proxy_drive', clientIP(ctx.request), clientCountry(ctx.request), clientUA(ctx.request)));
    const headers = new Headers({
      'Content-Type': fileRow.mime_type || 'application/octet-stream',
      'Content-Disposition': contentDisposition(fileRow.filename, ascii(fileRow.filename)),
      'Cache-Control': 'no-store',
      'X-Zansoft-Delivery': 'drive-api-proxy',
      'Accept-Ranges': 'bytes',
    });
    const upstreamLength = upstream.headers.get('content-length');
    headers.set('Content-Length', upstreamLength || String(fileRow.file_size));
    const upstreamRange = upstream.headers.get('content-range');
    if (upstreamRange) headers.set('Content-Range', upstreamRange);
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (e) {
    console.error('[zansoft] drive proxy failed', e.message);
    return html('Backup download is temporarily unavailable. Please try again later.', 503);
  }
}

function ascii(name) {
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_').replace(/\s+/g, ' ').trim();
  return `${base || 'file'}.${dot > 0 ? name.slice(dot + 1).toLowerCase() : ''}`;
}

async function recordDownload(supa, fileId, outcome, ip, country, ua) {
  const ipHash = ip ? await hashIp(ip) : null;
  try {
    await supa.insert('download_events', {
      storage_file_id: fileId,
      outcome,
      ip_hash: ipHash,
      country: country || null,
      user_agent: ua || null,
    });
  } catch (e) {
    console.error('[zansoft] download event insert failed', e.message);
  }
}

/** IP never stored raw — SHA-256 hash for abuse monitoring. */
async function hashIp(ip) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`zansoft-dl:${ip}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// dl is a navigation click; only export GET-shaped handlers.
export const onRequestHead = guard(async () => new Response(null, { status: 405 }));
