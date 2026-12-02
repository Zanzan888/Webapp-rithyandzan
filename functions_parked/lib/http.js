// HTTP helpers: JSON responses, API errors, rate limiting (best effort,
// per-isolate — pair with Cloudflare WAF rules for guaranteed limits).

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const jsonHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...jsonHeaders, ...extraHeaders },
  });
}

export function html(message, status = 200) {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>ZanSoft</title>` +
      `<body style="font-family:system-ui;background:#0b1020;color:#e2e8f0;display:grid;place-items:center;height:96vh;text-align:center">` +
      `<div><h1 style="font-weight:600">${esc(message)}</h1>` +
      `<p style="color:#94a3b8"><a style="color:#818cf8" href="/">Back to downloads</a></p></div>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } }
  );
}

/**
 * Wraps a Pages Functions handler with consistent error handling + logging.
 * Usage: export const onRequestGet = guard(async (ctx) => { ... })
 */
export function guard(handler) {
  return async (ctx) => {
    try {
      return await handler(ctx);
    } catch (e) {
      const rid = crypto.randomUUID();
      const detail = {
        requestId: rid,
        path: new URL(ctx.request.url).pathname,
        code: e.code || (e instanceof ApiError ? e.code : 'internal'),
        message: e.message && e.code === 'config_missing' ? e.message : undefined,
        stack: e.stack,
      };
      console.error('[zansoft error]', JSON.stringify(detail));
      if (e instanceof ApiError) {
        return json(
          {
            ok: false,
            error: { code: e.code, message: e.message, ...e.extra },
            requestId: rid,
          },
          e.status
        );
      }
      return json(
        { ok: false, error: { code: 'internal_error', message: 'Something went wrong. Try again shortly.' }, requestId: rid },
        500
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Best-effort rate limiting (per worker isolate). Sliding window by IP.
// ---------------------------------------------------------------------------
const buckets = new Map();

export function rateLimit(request, name, maxPerMin) {
  const ip = clientIP(request) || 'unknown';
  const key = `${name}:${ip}`;
  const now = Date.now();
  const windowMs = 60_000;
  let entry = buckets.get(key);
  if (!entry) {
    entry = { hits: [] };
    buckets.set(key, entry);
  }
  entry.hits = entry.hits.filter((t) => now - t < windowMs);
  if (entry.hits.length >= maxPerMin) {
    throw new ApiError(429, 'rate_limited', 'Too many requests. Please slow down.');
  }
  entry.hits.push(now);
  if (buckets.size > 5000) buckets.clear(); // crude memory bound
}

export function clientIP(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    ''
  );
}

export function clientCountry(request) {
  return request.headers.get('cf-ipcountry') || '';
}

export function clientUA(request) {
  return (request.headers.get('user-agent') || '').slice(0, 200);
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------
export function parseCookies(request) {
  const header = request.headers.get('cookie') || '';
  const out = {};
  for (const part of header.split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1);
  }
  return out;
}

export function isSecure(request) {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function requestOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}

/** Reject cross-site writes (CSRF defense-in-depth with SameSite cookies). */
export function assertSameSiteWrite(request) {
  const origin = request.headers.get('origin');
  if (origin) {
    if (!originMatches(origin, request)) {
      throw new ApiError(403, 'bad_origin', 'Cross-origin request rejected.');
    }
  }
  if (request.method !== 'GET' && !request.headers.get('x-zansoft-api')) {
    throw new ApiError(403, 'csrf_check', 'Missing API header.');
  }
}

function originMatches(origin, request) {
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}
