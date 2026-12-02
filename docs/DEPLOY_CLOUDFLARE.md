# 3 — Deploy to Cloudflare Pages — directly from your PC (NO GitHub)

Cloudflare supports **direct uploads** with Wrangler. The workflow never touches git.

## 3.1 One-time login
```bash
npx wrangler login
```
Opens the browser → authorize `zansoft` Pages project creation on first push.

## 3.2 First build + deploy
```bash
npm run build
npx wrangler pages deploy dist --project-name zansoft
```
Output prints your production URL, e.g. `https://zansoft.pages.dev`.

Earlier stub deployment? Deploying again with the same project name updates it in-place (atomic, instant).

## 3.3 Add the environment (secrets + vars)
After the first deploy, **Dashboard → Pages → zansoft → Settings → Environment variables** (set in *Production*):

| Name                  | Value                                   | Secret? |
|-----------------------|-------------------------------------------|---------|
| VITE_SUPABASE_URL     | `https://xxxx.supabase.co`               | No      |
| VITE_SUPABASE_ANON_KEY| anon key                                 | No      |
| SUPABASE_URL          | same URL                                 | No      |
| SUPABASE_SERVICE_KEY  | service_role key                          | **Yes** |
| GDRIVE_CLIENT_ID      | Drive OAuth client id                     | **Yes** |
| GDRIVE_CLIENT_SECRET  | Drive OAuth client secret                 | **Yes** |
| GDRIVE_REFRESH_TOKEN  | refresh token                             | **Yes** |
| GDRIVE_FOLDER_ID      | backup folder id                          | **Yes** |

*(R2 keys — `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` — only needed for presigned large uploads. The R2 bucket binding comes from `wrangler.toml`.)*

Or via CLI without GitHub:
```bash
npx wrangler pages secret put SUPABASE_SERVICE_KEY --project-name zansoft
npx wrangler pages secret put GDRIVE_REFRESH_TOKEN --project-name zansoft
# …repeat for every secret above
```

**For VITE_ vars to reach the frontend they must exist at build time:**
```powershell
# PowerShell — before npm run build
$env:VITE_SUPABASE_URL="https://xxxx.supabase.co"
$env:VITE_SUPABASE_ANON_KEY="eyJ..."
npm run build
npx wrangler pages deploy dist --project-name zansoft
```

## 3.4 Redeploying (every change)
```bash
npm run build && npx wrangler pages deploy dist --project-name zansoft
```
Or simply:
```bash
npm run deploy
```

## 3.5 Cloudflare edge settings (dashboard, optional but recommended)
- **Speed → Optimization**: enable Brotli, HTTP/3, Early Hints.
- **Caching**: cache everything for `/assets/*` ( hashed names → immutable, 1 year max-age is already emitted by Vite).
- **Security → WAF**: rate limiting rule `(!startswith(http.request.uri.path, "/api/download"))` → 60 req/min per IP; add a stricter `/api/upload` rule (10/min) + Turnstile on admin login if you want bot protection.
- **Firewall → Bots**: enable "block automated traffic to /api/*".
- **Logs**: enable Worker Trace events for `/api/*` to monitor download health.

## 3.6 Custom domain
Pages → zansoft → **Custom domains** → add e.g. `zansoft.com` and `www`. Certificates are automatic.
