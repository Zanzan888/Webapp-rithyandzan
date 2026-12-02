#!/usr/bin/env node
// Applies a CORS policy to the ZanSoft R2 bucket so the admin browser can PUT
// large files directly to R2 via presigned URLs (the upload never touches the
// frontend server). Requirement for multipart + single PUT flows.
//
// Usage:
//   node scripts/seed-r2-cors.mjs                          # uses .dev.vars + defaults
//   node scripts/seed-r2-cors.mjs https://zansoft.com https://dl.zansoft.com
import { readFile } from 'node:fs/promises';
import { AwsClient } from 'aws4fetch';

function parseDotEnv(text) {
  const vars = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.includes('# ---') && m[1] && m[2] !== undefined) {
      vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return vars;
}

const origins = process.argv.slice(2);
const envText = await readFile(new URL('../.dev.vars', import.meta.url), 'utf8').catch(() => '');
const vars = parseDotEnv(envText);
const cfg = {
  account: vars.R2_ACCOUNT_ID,
  bucket: vars.R2_BUCKET,
  accessKeyId: vars.R2_ACCESS_KEY_ID,
  secretAccessKey: vars.R2_SECRET_ACCESS_KEY,
};
if (!cfg.account || !cfg.bucket || !cfg.accessKeyId) {
  console.error('Missing R2_ACCOUNT_ID / R2_BUCKET / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY in .dev.vars');
  process.exit(1);
}
const allowed = origins.length ? origins : [...(vars.SMOKE_BASE_URL ? [vars.SMOKE_BASE_URL] : []), 'http://localhost:8788', 'http://127.0.0.1:8788', `https://${cfg.custom || 'zansoft.pages.dev'}`];

const corsXml = `<?xml version="1.0" encoding="UTF-8"?>
<CORSConfiguration>
${allowed
  .map(
    (o) => `  <CORSRule>
    <AllowedOrigin>${o}</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>`
  )
  .join('\n')}
</CORSConfiguration>`;

const client = new AwsClient({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, service: 's3', region: 'auto' });
const url = `https://${cfg.account}.r2.cloudflarestorage.com/${cfg.bucket}?cors`;
const res = await client.fetch(new Request(url, { method: 'PUT', body: corsXml, headers: { 'Content-Type': 'application/xml' } }));
if (res.ok) {
  console.log(`✓ CORS applied to bucket ${cfg.bucket} for origins:\n  ${allowed.join('\n  ')}`);
} else {
  console.error(`✗ Failed (${res.status}): ${await res.text()}`);
  process.exit(1);
}
