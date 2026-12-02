# 4 — Local testing (full stack, still no GitHub)

## 4.1 Frontend only (demo data)
```bash
npm run dev
```
→ http://127.0.0.1:5173 — everything browsable with the embedded sample catalog.

## 4.2 Full stack (real Supabase + real R2 + real functions)
1. Copy keys into `.env` (see docs/SUPABASE_SETUP.md 1.3–1.4).
2. Build, then run the Pages runtime locally — it serves the built SPA **and** your Functions **and** the R2 binding from `wrangler.toml`:
```bash
npm run build
npx wrangler pages dev dist --port 8788
```
→ http://127.0.0.1:8788 — downloads and uploads behave exactly as in production.
3. Local secrets for the Functions (per-machine, `wrangler pages dev` reads `.dev.vars`):

```
# .dev.vars (git-ignorable, local only)
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_SERVICE_KEY=eyJ...service_role...
GDRIVE_CLIENT_ID=...
GDRIVE_CLIENT_SECRET=...
GDRIVE_REFRESH_TOKEN=...
GDRIVE_FOLDER_ID=...
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=zansoft-files
```

## 4.3 What to click through (acceptance path)
1. **Navbar** — hovering each category opens the subcategory dropdown; active tab keeps its red underline after navigation.
2. **Hero** — red diagonal glow renders; both CTAs navigate; "Thousands… One destination." shown.
3. **Search** — ⌘K / Ctrl-K opens the modal; typing filters live; ↑/↓/Enter navigates.
4. **Category pages** — sub-filter pills re-filter the grid; pagination limits to 12/page.
5. **App page** — screenshots strip, requirements table, changelog timeline; right panel lists mirrors.
6. **Download** (the critical one):
   - With a real R2 file → browser receives the actual installer, starts saving immediately, no Drive page anywhere. Pause/resume works (Range).
   - With an external mirror → interstitial displays `hostOf(url)` for 3s → proceeds.
   - In demo mode → clearly labeled demo flow.
7. **Admin** — `/admin` is gated: logged-out → login; non-admin role → access denied; admin → dashboard numbers, app CRUD, publish/feature toggles, category create, **storage upload → row appears with backup state**, broken-link report resolve/reopen, stats page.
8. **Responsive** — resize to 880px (burger menu) and 620px (single-column cards).

## 4.4 Quick sanity for security
- `.env` / `.dev.vars` never committed (this template ships `.gitignore`).
- Open DevTools → Network on a real download: the response to `/api/download` carries `Content-Disposition: attachment` — and no Drive/preview hostname appears in the URL bar.
- Supabase: anon user `insert` on `storage_files` must fail. Try `supabase.from('storage_files').insert({})` in the console — expect an RLS error.
