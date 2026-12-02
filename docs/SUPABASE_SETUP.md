# 1 — Supabase Setup (database + auth)

## 1.1 Create the project
1. Go to https://supabase.com/dashboard → **New project**.
2. Pick a name (`zansoft`), a **database password you store safely**, and the region closest to your visitors.

## 1.2 Create the schema
1. In the project sidebar open **SQL Editor** → **New query**.
2. Paste the entire contents of `supabase/schema.sql` → **Run**.
   This creates: `profiles, categories, applications, download_links, screenshots, storage_files, download_clicks, reports`, all RLS policies, triggers (updated_at, download counter, profile-on-signup), the `daily_click_counts` RPC, and the 8 seed categories.

## 1.3 Get the public keys (safe for the browser)
**Project Settings → API** → copy:
- `Project URL` → `VITE_SUPABASE_URL`
- `anon public` key → `VITE_SUPABASE_ANON_KEY`

Put both into `.env` (copy `.env.example`):

```ini
VITE_SUPABASE_URL=https://xxxx.supabase.co
VITE_SUPABASE_ANON_KEY=eyJhbGciOi...
```

The anon key is fine in the frontend — **Row Level Security** (created by the SQL above) protects every table. Signed admins can write; everyone else can read published rows and insert only `download_clicks` / `reports`.

## 1.4 Also supply server credentials for the download/upload Functions
Copy the URL + **service_role** key (secret!) for the Cloudflare Pages environment later — **never** prefix these with `VITE_`:

- `SUPABASE_URL`          (same URL)
- `SUPABASE_SERVICE_KEY`  (service_role key)

## 1.5 Create your admin
1. **Authentication → Providers → Email** — enable. For an internal-only deployment optionally disable *open sign-up* after creating your user (**Settings → Auth → Disable new user signups**).
2. **Authentication → Users → Add user** — e.g. `admin@zansoft.com` + a strong password.
3. In **SQL Editor** promote the user:

```sql
update public.profiles set role = 'admin' where id = (
  select id from auth.users where email = 'admin@zansoft.com'
);
```

4. Sign in at `/admin/login` on the site.

## 1.6 Withstand scale & outages (free tier facts)
| Supabase free tier          | Limit                 | Upgrade when…                       |
|------------------------------|-----------------------|-------------------------------------|
| Database size                | 500 MB                | Catalog > ~20k apps with metadata   |
| Auth MAU                     | 50,000                | Admin-only use → you never will     |
| Bandwidth (egress)           | 5 GB / month          | Metadata traffic is tiny; downloads never touch Supabase |
| Paused after 1 week idle     | Free projects pause   | Paid plan always-on, or keep activity |

**Backups** — free tier has no automatic backups. Run locally:

```bash
pg_dump "$SUPABASE_DB_URL" -Fc -f backup-$(date +%F).dump   # weekly cron / manual
```

The database stores **metadata only** — your biggest asset (files) lives in R2/Drive, so DB backups are small and fast to restore.
