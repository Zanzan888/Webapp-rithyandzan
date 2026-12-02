# Build Plan — Full Software Download Website (GetIntoPC style)

> **Status:** the agent is executing this plan now, in the `../softsite/` folder
> (scaffold + schema done = Phase 1). If you rebuild from zero, remember the
> existing ZanSoft project in this repo already implements most phases — point
> the AI at that code as reference instead of writing everything from scratch.

Copy the whole plan below (or step by step, one phase at a time) into your AI agent.
Tell the AI: **"Do Phase 1 first, show me the result, then continue to the next phase."**

---

## 0. Master prompt (paste this first)

```text
You are my full-stack developer. Build a complete software download website
(like getintopc.com) with a public site for visitors and an admin panel for me.

Stack (do not change it):
- Frontend: Vite + React 18 + react-router-dom v6, plain CSS or Tailwind
- Database + auth: Supabase (Postgres, Row Level Security ON everywhere)
- Hosting + API: Cloudflare Pages + Pages Functions (files in /functions)
- File storage: Cloudflare R2 bucket (binding name R2_BUCKET), public files
  are NEVER public — always streamed through /api/download
- Optional backup storage: Google Drive via OAuth refresh token (server side only)

Rules:
- Build it phase by phase. Finish a phase, list what you did + how to test it,
  then wait for my "continue".
- Never put secrets in frontend code. VITE_ prefix only for public anon keys.
- All server-only credentials go in Cloudflare Pages env vars / .dev.vars.
- Give me every SQL migration as one .sql file I can run in Supabase SQL editor.
- Write clean, commented code and keep folder structure tidy.
```

---

## 1. Accounts & config checklist (you do this before coding)

| # | Account            | Get                                          | Where it goes                                  |
|---|--------------------|----------------------------------------------|------------------------------------------------|
| 1 | Supabase project   | Project URL + anon key + service_role key    | anon → `.env` (VITE_), service → Pages secret  |
| 2 | Cloudflare account | free plan enough                             | `npx wrangler login`                           |
| 3 | R2 bucket          | create `PROJECT-files` (+ `-dev` for local)  | `wrangler.toml` binding                        |
| 4 | R2 S3 API token    | account id + access key id + secret          | Pages secrets (large presigned uploads)        |
| 5 | Google Cloud OAuth | client id + secret + refresh token + folder  | Pages secrets (optional backup)                |
| 6 | Your admin user    | Supabase → Auth → add user → promote in SQL  | login at `/admin/login`                        |

---

## 2. Database schema (Phase 1 — files: `supabase/schema.sql`)

Tables:
- `profiles` — id = auth.users.id, role (`user` | `admin`), display name
- `categories` — slug, name, icon, sort
- `applications` — slug, title, short desc, long desc (markdown), category_id,
  version, size, date, requirements, specs, is comment, published/featured/recommended flags, click counters
- `download_links` — application_id, label, url, type (`r2` | `gdrive` | `external`),
  sort, filename, file_size, storage_file_id
- `screenshots` — application_id, url, sort
- `storage_files` — application_id, filename, file_size, mime, r2_object_key,
  google_drive_file_id, primary_storage, backup_status
- `download_clicks` — application_id, link_id, country/device meta, created_at
- `reports` — application_id, reason, message, status

Also include:
- RLS policies: everyone can read *published* rows; only `role='admin'`
  profiles can write apps/categories/links; visitors may insert
  `download_clicks` and `reports` only
- Trigger: auto-create profile on signup; `updated_at` triggers
- RPC `daily_click_counts(days int)` for stats charts
- Seed: 8–10 categories (Browsers, Graphics, Multimedia, Antivirus, …)

**Acceptance:** run file in Supabase SQL editor → no errors, tables + seed visible.

---

## 3. Public site (Phase 2 — `src/pages/*`)

Pages and features:
1. **Home** — hero search bar, Featured slider, Recommended, Latest uploads,
   category tiles, top downloads of the week
2. **Category page** `/category/:slug` — grid of app cards (icon, title, version, size), pagination
3. **Search** `/search?q=` — full-text search on title + description (Supabase `ilike` or `textSearch`)
4. **App detail** `/app/:slug` — THE important page:
   - title, version, size, category badge, date posted
   - description (rendered markdown), screenshots (click to zoom), specs table
   - big green **Download** button (single, no interstitial) + secondary
     mirrors list (R2 cloud, Google Drive, External URL)
   - version history / changelog list
   - click on any button → `POST` row in `download_clicks`, then open download
5. **Report page** — visitors flag broken downloads (saves to `reports`)
6. Static pages: About, Contact, DMCA / copyright, Privacy, Terms
7. Footer with categories; header with search + login link; fully responsive; dark theme like getintopc (optional)

**Acceptance:** navigate home → category → app → download button visible (demo data).

---

## 4. Download API (Phase 3 — `functions/api/`)

- `GET /api/download?file=<r2_key>` — stream from R2 binding with
  `Content-Disposition: attachment`, support Range header (resume),
  correct MIME for exe/msi/zip/7z, CORS open
- `GET /api/download?link=<link_id>` or `?app=<id>&l=<link_id>` — resolve from
  Supabase with service key:
  - `r2` → stream from R2
  - `gdrive` → server fetches bytes from Drive API and re-streams (visitor never
    sees Drive UI)
  - `external` → 302 redirect to the mirror URL
- `GET /api/download?...&probe=1` → JSON `{ok, size}` used by admin "test download"
- `PUT /api/upload?app=<id>&filename=X` → stream request body into R2,
  record `storage_files` + mirror `download_links` row (type r2, sort -1 → primary)
- `?large=1` same endpoint returns a presigned PUT URL to R2 S3 endpoint
  (for files > ~90 MB) — needs R2 S3 token secrets
- Secrets used here: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `R2_*`, `GDRIVE_*`

**Acceptance:** upload a small zip from admin → public app page → click → file downloads.

---

## 5. Admin panel (Phase 4 — `src/pages/admin/*`)

Routes (all guarded — only `role='admin'`):
- `/admin/login` — Supabase email login
- `/admin` dashboard — counts: apps, downloads today/week, pending reports
- `/admin/apps` — list, filter by category/status, search, publish toggle
- `/admin/apps/new` + `/admin/apps/:id/edit` — the editor:
  - fields: title, slug, category (select), version, size, short + long
    description (markdown editor), requirements, changelog list, screenshots URLs
  - **Downloads section**: upload file to R2 with progress bar (xhr to
    `/api/upload`), show stored files with "test" + "probe" + copy direct link
  - **Mirror URLs**: label + URL rows (type external), saved to `download_links`
  - visibility toggles: Published / Featured / Recommended
- `/admin/categories` — CRUD categories
- `/admin/storage` — all `storage_files`, probe R2 availability
- `/admin/stats` — downloads chart (daily RPC), top apps
- `/admin/reports` — list + mark handled

**Acceptance:** admin can log in, create category + app with screenshot + upload zip → app appears on public site.

---

## 6. Security & hygiene (Phase 5)

- RLS on every table (done in schema) — service key only inside Functions
- Admin check both client side (redirect) AND server side (API writes) 
- Validate upload filename: only `.exe .msi .zip .7z`, sanitize, max size
- Optional VirusTotal hash lookup (`VT_API_KEY`) after upload
- Optional TOTP 2FA on admin login
- Cloudflare dashboard (document for me, not code): rate limit `/api/upload`
  10/min, `/api/download` 60/min, bot block on `/api/*`, Brotli/HTTP3 on

---

## 7. SEO & polish (Phase 6)

- Per-page `<title>` + meta description + Open Graph tags (react-helmet or manual)
- `sitemap.xml` + `robots.txt` generator (from `applications` table)
- Clean slugs everywhere, canonical URLs, lazy-load images, skeleton loaders
- 404 page, error states, empty states

---

## 8. Deploy (Phase 7 — test on my PC first)

Local: `npm install` → copy `.env.example` → `.env` (VITE_ vars) → `npm run dev`
Full local stack: `.dev.vars` (server secrets) → `npm run pages:dev`
Deploy:
```powershell
$env:VITE_SUPABASE_URL="..."; $env:VITE_SUPABASE_ANON_KEY="..."
npm run build
npx wrangler pages deploy dist --project-name PROJECTNAME
npx wrangler pages secret put SUPABASE_SERVICE_KEY --project-name PROJECTNAME
```
(Repeat secret put for every secret in the table above. VITE_ vars must exist
before build — no CI.)

**Final acceptance test (all must pass):**
1. Visitor: home loads fast, search works, category works
2. App page shows real screenshots + spec + changelog
3. Download button downloads the real file (test resume by pausing)
4. External mirror shows domain → redirects correctly
5. Broken-link report submits; visible in admin reports
6. Admin: login, CRUD app with upload, edit, publish, stats update
7. Lighthouse mobile > 85; sitemap contains every published app
```
