# 2 — Cloud Storage: Cloudflare R2 (primary) + Google Drive (backup)

## 2.1 Cloudflare R2 — primary download storage

### Create the bucket
1. Cloudflare Dashboard → **R2 Object Storage** → **Create bucket** → `zansoft-files` (plus `zansoft-files-dev` for local testing).
2. Keep the bucket **not publicly accessible** — downloads go through our Function which sets `Content-Disposition: attachment`.

### Bind it to the Pages project
`wrangler.toml` already declares the binding:

```toml
[[r2_buckets]]
binding = "R2_BUCKET"
bucket_name = "zansoft-files"
preview_bucket_name = "zansoft-files-dev"
```

### S3 credentials (for presigned uploads of very large files)
R2 → **Manage R2 API tokens** → *API token with Object Read & Write* → set as Pages secrets:

```
R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET_NAME=zansoft-files
```

These exist **only server-side**. The browser never sees them.

### How downloads flow
```
Visitor clicks Download
  → /download/<id> interstitial (shows the file name + storage)
  → GET /api/download?app=<id>&l=<link>
      type=r2      → R2_BUCKET.get(key) streamed, attachment header, Range/Resume handled
      type=gdrive  → Drive API bytes streamed with attachment header (NO preview page, ever)
      type=external→ 302 → external mirror (domain was displayed first)
```

## 2.2 Google Drive — backup copies only

1. https://console.cloud.google.com → create project `zansoft`.
2. **APIs & Services → Library** → enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen** → Internal/test; add scopes `https://www.googleapis.com/auth/drive`.
4. **Credentials → Create OAuth client ID (Web app)** → authorized redirect URI `https://developers.google.com/oauthplayground`.
5. Open https://developers.google.com/oauthplayground → gear icon → set your client ID/secret → select scope → **Authorize** → **Exchange for refresh token** → copy the **refresh token**.
6. Create (or pick) the Drive folder for backups and copy its ID from the folder URL.

Set all as Pages secrets (server-only):

```
GDRIVE_CLIENT_ID
GDRIVE_CLIENT_SECRET
GDRIVE_REFRESH_TOKEN
GDRIVE_FOLDER_ID
```

### Rules the code enforces
- Drive files are uploaded with the stored refresh token → tokens never touch the browser.
- Downloads of Drive-held files go through `/api/download` → bytes are re-streamed with `Content-Disposition: attachment`. **No Drive preview/confirm page is ever opened.**
- If Drive can't serve (quota/permission), the Function answers `502` with a clear error — we never fake a working link.
- Admin sees backup status per file: `synced / none / failed`.

### Upload options in the app
- **≤ ~90 MB** — streamed through the Function (R2 put + optional Drive multipart backup + DB record + live mirror link).
- **> 90 MB** — the Function hands a **presigned PUT URL** (valid 15 min) so the browser uploads straight to R2's S3 endpoint; the DB record is created by the admin with "Attach existing file" if you use this path.

## 2.3 Free-tier ceilings (be honest about them)
| Service | Free allowance | Practical ceiling |
|---------|----------------|-------------------|
| R2 storage | 10 GB/month included | Upgrade or prune; egress is free → unlimited download bandwidth is the real superpower here |
| R2 Class A ops (write/list) | 1M / month | Uploads only — fine |
| R2 Class B ops (read) | 10M / month | Streaming entries count once per request, even with Range |
| Drive API upload | ~750 GB / day per project | Backup copies of huge files may need multiple days or selective backup |
| Drive quota/virus scan | Large files >~25 MB require `alt=media` flows | Handled (`?alt=media` + acknowledgeAbuse) |

Never promise "unlimited downloads" to users — quote that direction only internally, plan an upgrade path when R2 storage nears 10 GB (manageable: $0.015/GB-month on the pay-as-you-go plan, no egress fee).
