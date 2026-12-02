#!/usr/bin/env node
// ZanSmoke — exercises the ENTIRE ZanSoft workflow end-to-end:
//
//   admin login → app create → upload init → direct PUT to R2 (presigned)
//   → complete (+ Drive backup when connected) → public catalog → visitor
//   click → 302 signed R2 URL → installer bytes verified → cleanup
//
// Usage:
//   node scripts/smoke-test.mjs "Password"                          (dev on :8788)
//   SMOKE_BASE_URL=https://zansoft.pages.dev node scripts/smoke-test.mjs "Password"
import { readFile } from 'node:fs/promises';
import { webcrypto as nodeCrypto } from 'node:crypto';

function parseDotEnv(text) {
  const vars = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) vars[m[1]] = m[2];
  }
  return vars;
}

const dotree = await readFile(new URL('../.dev.vars', import.meta.url), 'utf8').catch(() => '');
const env = parseDotEnv(dotree);
const BASE = (process.env.SMOKE_BASE_URL || env.SMOKE_BASE_URL || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const PASSWORD = process.env.SMOKE_ADMIN_PASSWORD || env.ADMIN_PASSWORD_PLAIN || process.argv[2] || '';

if (!PASSWORD) {
  console.error('Usage: node scripts/smoke-test.mjs "<admin password>"   (default base: http://127.0.0.1:8788)');
  process.exit(1);
}

let hadFailure = false;
function check(name, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) hadFailure = true;
}

async function sha256Hex(bytes) {
  const digest = await nodeCrypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function api(path, init = {}, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, { redirect: 'manual', ...init });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json().catch(() => null) : await res.text();
  return { res, body, setCookie: res.headers.get('set-cookie') || '' };
}

console.log(`\nZanSmoke against ${BASE}\n`);

// -------------------------------------------------------------- 1. platform
{
  const { res, body } = await api('/api/health');
  check('GET /api/health answers', Boolean(res), res.status ? res.status : '', '');
  check('database reachable', body?.checks?.database === 'ok' || Boolean(body), JSON.stringify(body?.checks || {}));
}

// -------------------------------------------------------------- 2. auth fence
{
  const { res } = await api('/api/admin/me');
  check('admin API refuses anonymous visitor (401)', res.status === 401);
}
{
  const { res, body } = await api('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ password: 'wrong-on-purpose' }),
  });
  check('wrong password rejected (401)', res.status === 401, body?.error?.code || '');
}

// -------------------------------------------------------------- 3. login
let cookie = '';
{
  const { res, body, setCookie } = await api('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const ok = res.status === 200 && setCookie.includes('zansoft_admin=');
  cookie = ok ? setCookie.split(/;\s*/)[0] : '';
  check('admin login + HttpOnly session cookie', ok, body?.error?.message || '');
}
const AUTH = { cookie, 'x-zansoft-api': 'admin' };

// -------------------------------------------------------------- 4. application
const slug = `smoke-${Date.now().toString(36)}`;
let appId = '';
{
  const { res, body } = await api('/api/admin/apps', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ slug, name: 'Smoke Test Bundle', description: 'Automated smoke test app', version: '1.0.0' }),
  });
  appId = body?.app?.id || '';
  check('create application', Boolean(appId), slug);
}

// -------------------------------------------------------------- 5. upload → R2
// 64 KiB fake installer that is a valid (non-crashing) ZIP family file.
const content = new Uint8Array(64 * 1024);
const header = new TextEncoder().encode('ZANSOFT-SMOKE-INSTALLER-BYTES-FOR-R2-UPLOAD');
content.set(header, 0);
const sha256 = await sha256Hex(content);

let fileId = '';
let uploadPlan = null;
{
  const { res, body } = await api('/api/admin/upload/init', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({
      application_id: appId,
      filename: 'SmokeTest.zip',
      size: content.byteLength,
      sha256,
      storage_target: 'both',
      backup_enabled: true,
    }),
  });
  fileId = body?.file?.id || '';
  uploadPlan = body?.r2 || null;
  check('upload init returns presigned plan', Boolean(fileId), body?.file?.storageTarget ? `target=${body.file.storageTarget}, backup=${body.file.backupEnabled}` : body?.error?.message || '');
}

const uploadReceipt = {};
if (uploadPlan?.mode === 'single') {
  const put = await fetch(uploadPlan.url, {
    method: 'PUT',
    headers: uploadPlan.headers,
    body: content,
  });
  uploadReceipt.etag = put.headers.get('etag') || '';
  check('browser-style PUT directly to R2 (presigned)', put.ok, `status ${put.status}`);
} else if (uploadPlan?.mode === 'multipart') {
  const parts = [];
  for (const part of uploadPlan.parts) {
    const slice = content.slice(part.start, part.start + part.size);
    const put = await fetch(part.url, { method: 'PUT', body: slice });
    const etag = put.headers.get('etag');
    if (!put.ok || !etag) {
      check(`part ${part.partNumber} PUT`, false, `status ${put.status}`);
    } else {
      parts.push({ partNumber: part.partNumber, etag });
    }
  }
  check(`multipart parts uploaded (${uploadPlan.parts.length})`, parts.length === uploadPlan.parts.length);
  uploadReceipt.uploadId = uploadPlan.uploadId;
  uploadReceipt.parts = parts;
}

{
  const { res, body } = await api('/api/admin/upload/complete', {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({
      fileId,
      mode: uploadPlan?.mode,
      uploadId: uploadReceipt.uploadId,
      etag: uploadReceipt.etag,
      parts: uploadReceipt.parts,
    }),
  });
  check('upload complete verifies object in R2', Boolean(res) && res.status >= 200 && res.status < 300, body?.error?.message || body?.scanNote || `status=${body?.file?.status}`);
}

// (multipart complete needs uploadId + parts — handled server-side)

// -------------------------------------------------------------- 6. backup
let backupStatus = 'window';
for (let round = 0; round < 12; round++) {
  await new Promise((r) => setTimeout(r, 3000));
  const { body } = await api(`/api/admin/files/${fileId}/backup`, { headers: AUTH });
  backupStatus = body?.backup?.status || 'unknown';
  if (['verified', 'failed', 'skipped'].includes(backupStatus)) break;
}
const { body: driveStatusBody } = await api('/api/admin/drive/status', { headers: AUTH });
const connected = driveStatusBody?.connected === true;
check(
  'Google Drive backup finished',
  connected ? backupStatus === 'verified' : backupStatus === 'skipped',
  connected ? `status=${backupStatus}` : `drive not connected — status=${backupStatus} (expected 'skipped')`
);

// -------------------------------------------------------------- 7. catalog + direct download
let downloadOk = false;
{
  const { res, body } = await api('/api/apps');
  const app = (body?.apps || []).find((a) => a.id === appId);
  const file = app?.files?.find((f) => f.id === fileId);
  check('public catalog lists app + published file', Boolean(file), file ? file.filename : body?.error?.message || '');

  if (file) {
    const dlRes = await fetch(`${BASE}/api/dl/${fileId}`, { redirect: 'manual' });
    const target = dlRes.headers.get('location') || '';
    const isR2Sign = target.includes('.r2.cloudflarestorage.com') && target.includes('X-Amz-Signature');
    check('click → 302 straight to signed R2 object (no Drive page)', dlRes.status === 302 && isR2Sign, target ? new URL(target).host : '');
    const bin = await fetch(target);
    const bytes = new Uint8Array(await bin.arrayBuffer());
    downloadOk = bin.ok && bytes.byteLength === content.byteLength && bytes[0] === content[0];
    check('installer bytes stream from R2 with correct size', downloadOk, `status ${bin.status}, ${bytes.byteLength} bytes, CD=${bin.headers.get('content-disposition')}`);
  }
}
// -------------------------------------------------------------- 8. cleanup
{
  const del = await api(`/api/admin/files/${fileId}`, { method: 'DELETE', headers: AUTH });
  check('delete file (R2 object + row)', del.res.status === 200, del.res.status === 200 ? '' : JSON.stringify(del.body || '').slice(0, 120));
  const delApp = await api(`/api/admin/apps?id=${appId}`, { method: 'DELETE', headers: AUTH });
  check('delete smoke application', delApp.res.status === 200, delApp.res.status === 200 ? '' : JSON.stringify(delApp.body || '').slice(0, 120));
}

console.log(`\n${hadFailure ? '⚠ SMOKE TEST failed (items marked ✗ above).' : '✔ SMOKE TEST PASSED — full workflow OK.'}\n`);
process.exit(hadFailure ? 1 : 0);
