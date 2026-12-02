// Cloudflare R2 storage access via the S3-compatible API (SigV4 signing with
// aws4fetch). Files are uploaded **directly from the browser to R2** using
// presigned PUT URLs — multi-GB installers never pass through a serverless
// function. Downloads are short-lived presigned GET URLs (or, optionally,
// a public custom download domain with CDN caching).
//
// Credentials live only in server-side environment variables.

import { AwsClient } from 'aws4fetch';

let cachedClient = null;

export function r2Client(cfg) {
  if (!cachedClient) {
    cachedClient = new AwsClient({
      accessKeyId: cfg.R2_ACCESS_KEY_ID,
      secretAccessKey: cfg.R2_SECRET_ACCESS_KEY,
      service: 's3',
      region: 'auto',
    });
  }
  return cachedClient;
}

export function r2BaseUrl(cfg) {
  return `https://${cfg.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${cfg.R2_BUCKET}`;
}

export function publicDomainUrl(cfg, key) {
  return `https://${cfg.R2_CUSTOM_DOMAIN}/${encodeKey(key)}`;
}

function encodeKey(key) {
  return key.split('/').map((s) => encodeURIComponent(s)).join('/');
}

function urlWithKey(cfg, key, params = {}) {
  const url = new URL(`${r2BaseUrl(cfg)}/${encodeKey(key)}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  return url;
}

// ---------------------------------------------------------------------------
// Uploads (browser → R2) — presigned URLs
// ---------------------------------------------------------------------------

/** Presigned single PUT. Returns { url, headers } the browser must send. */
export async function presignPutObject(cfg, key, { contentType, contentDisposition, expiresSeconds }) {
  const url = urlWithKey(cfg, key);
  url.searchParams.set('X-Amz-Expires', String(expiresSeconds));
  const request = new Request(url, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': contentDisposition,
    },
  });
  const signed = await r2Client(cfg).sign(request, { aws: { signQuery: true } });
  return {
    url: signed.url,
    headers: { 'Content-Type': contentType, 'Content-Disposition': contentDisposition },
  };
}

/** Presigned multipart initiating request (called server-side). */
export async function createMultipartUpload(cfg, key, { contentType, contentDisposition }) {
  const url = urlWithKey(cfg, key, { uploads: 1 }); // POST /<key>?uploads
  const res = await r2Client(cfg).fetch(
    new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType, 'Content-Disposition': contentDisposition },
    })
  );
  if (!res.ok) throw new Error(`R2 CreateMultipartUpload failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const xml = await res.text();
  const m = xml.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!m) throw new Error(`R2 CreateMultipartUpload returned unexpected body: ${xml.slice(0, 200)}`);
  return m[1];
}

/** Presigned part PUT (browser → R2). */
export async function presignPutPart(cfg, key, uploadId, partNumber, expiresSeconds) {
  const url = urlWithKey(cfg, key, { partNumber: String(partNumber), uploadId });
  url.searchParams.set('X-Amz-Expires', String(expiresSeconds));
  const signed = await r2Client(cfg).sign(new Request(url, { method: 'PUT' }), { aws: { signQuery: true } });
  return signed.url;
}

/** Plan part layout for a multipart upload. */
export function multipartPlan(sizeBytes, cfg) {
  const MIN_PART = 5 * 1024 ** 2; // 5 MiB (R2 minimum, last part may be smaller)
  const desired = cfg.PART_SIZE_MB * 1024 ** 2;
  let partSize = Math.max(MIN_PART, desired);
  let partCount = Math.ceil(sizeBytes / partSize);
  if (partCount > 10000) {
    partSize = Math.ceil(sizeBytes / 10000 / MIN_PART) * MIN_PART;
    partCount = Math.ceil(sizeBytes / partSize);
  }
  const parts = [];
  for (let n = 1; n <= partCount; n++) {
    const start = (n - 1) * partSize;
    const size = Math.min(partSize, sizeBytes - start);
    parts.push({ partNumber: n, start, size });
  }
  return { mode: 'multipart', partSize, parts };
}

/**
 * Simplified multipart planning for the *download* side when only the size is
 * known; used by the upload init endpoint to describe ranges to the browser.
 */
export function descriptionForPlan(sizeBytes, plan, parts) {
  if (plan.mode === 'single') {
    return { mode: 'single', sizeBytes };
  }
  const partSizes = parts.map((p) => p.size);
  return { mode: 'multipart', sizeBytes, partSize: plan.partSize, partSizes };
}

/** Server-side multipart completion (called from the admin API). */
export async function completeMultipartUpload(cfg, key, uploadId, partList) {
  const url = urlWithKey(cfg, key, { uploadId });
  const xml =
    '<CompleteMultipartUpload>' +
    partList
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>';
  const res = await r2Client(cfg).fetch(
    new Request(url, {
      method: 'POST',
      body: xml,
      headers: { 'Content-Type': 'application/xml' },
    })
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`R2 CompleteMultipartUpload failed (${res.status}): ${text.slice(0, 400)}`);
  }
  const etag = (text.match(/<ETag>([^<]+)<\/ETag>/) || [])[1] || null;
  return { etag };
}

export async function abortMultipartUpload(cfg, key, uploadId) {
  const url = urlWithKey(cfg, key, { uploadId });
  const res = await r2Client(cfg).fetch(new Request(url, { method: 'DELETE' }));
  if (!res.ok && res.status !== 204) {
    console.error(`[zansoft] abort multipart failed: ${res.status}`);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Object inspection / deletion / ranged reads (server-side)
// ---------------------------------------------------------------------------

export async function headObject(cfg, key) {
  const res = await r2Client(cfg).fetch(new Request(urlWithKey(cfg, key), { method: 'HEAD' }));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`R2 HEAD failed (${res.status})`);
  return {
    size: Number(res.headers.get('content-length') || 0),
    etag: res.headers.get('etag') || '',
    contentType: res.headers.get('content-type') || '',
    contentDisposition: res.headers.get('content-disposition') || '',
    lastModified: res.headers.get('last-modified') || '',
  };
}

export async function deleteObject(cfg, key) {
  const res = await r2Client(cfg).fetch(new Request(urlWithKey(cfg, key), { method: 'DELETE' }));
  if (!res.ok && res.status !== 204) throw new Error(`R2 DELETE failed (${res.status})`);
  return true;
}

/** True when an ETag looks like a plain MD5 (single-part, unencrypted upload). */
export function etagIsMd5(etag) {
  return /^"[0-9a-f]{32}"$/.test(etag);
}

/** MD5 hex from an ETag when possible (used for backup verification). */
export function md5FromEtag(etag) {
  if (!etagIsMd5(etag)) return null;
  return etag.replace(/"/g, '');
}

/** Presigned download GET URL (visitor sees this URL inside the redirect). */
export async function presignGetDownload(cfg, key, expiresSeconds) {
  const url = urlWithKey(cfg, key);
  url.searchParams.set('X-Amz-Expires', String(expiresSeconds));
  const signed = await r2Client(cfg).sign(new Request(url, { method: 'GET' }), {
    aws: { signQuery: true },
  });
  return signed.url;
}

/** Server-side ranged GET of a small byte range. Returns ArrayBuffer. */
export async function readRange(cfg, key, offset, length) {
  const res = await r2Client(cfg).fetch(
    new Request(urlWithKey(cfg, key), {
      method: 'GET',
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    })
  );
  if (res.status !== 206 && res.status !== 200) {
    throw new Error(`R2 ranged GET failed (${res.status})`);
  }
  return res.arrayBuffer();
}
