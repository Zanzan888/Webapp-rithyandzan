# 5 — Security & performance playbook

## Security
| Area | Measure |
|------|---------|
| Secrets | R2 + Drive + service key live only in Pages Function env (`wrangler secret`). Frontend gets the anon key only — RLS caps its powers. |
| Auth | Supabase Auth email/password; admin decided by `profiles.role = 'admin'`; enforced again by every write policy in SQL (`is_admin()` security-definer). |
| Uploads | `/api/upload` accepts only `.exe .msi .zip .7z`, injects server-side name sanitization, streams straight to R2 (bucket is private). |
| Downloads | `/api/download` never trusts the browser: object keys resolve from DB rows (`download_links`/`storage_files`), never from user input in prod paths. |
| Visitors | `download_clicks` / `reports` are the only anon inserts — `with check (true)` on minimal columns. |
| Transport | Everything is HTTPS on `*.pages.dev` + custom domains (auto TLS). |

**Before publishing a file**: only add installers from authorized sources. ZanSoft's model (link directory + your own R2 copies) must not carry pirated or cracked software — the DMCA page handles takedowns.

## Performance
| Technique | Where |
|-----------|-------|
| CDN caching | `assets/*` immutable 1y (Vite hashing); Function downloads set `max-age=86400` for R2 streams |
| Lazy images | screenshots + icons use `loading="lazy"` |
| Pagination | category pages: 12 per page, indexed `(published, downloads desc)` |
| Query design | denormalized `applications.downloads` counter avoids count-on-read; single round-trip embeds for lists |
| Bot control | WAF rules for `/api/*`, Turnstile on admin |
| Observability | Worker trace logs for `/api/*`; Supabase logs for SQL |
| Backups | weekly `pg_dump` (free tier) + R2 object lifecycle (optional versioned bucket) |

## Scaling timeline (honest numbers)
| Stage | Traffic | What to do |
|-------|---------|------------|
| Launch | < 10k visits/day | All free tiers comfortably |
| Growth | 10k–100k/day | Keep Workers free (100k req/day paid only when exceeded); R2 pay-as-you-go ($0.015/GB-month storage, $0 egress); Supabase Pro ($25/mo) when DB>500MB or needing daily backups |
| Heavy | 100k+/day | Cloudflare Pro ($20/mo) for deeper WAF analytics; consider R2 custom domain for parallel file caching + Turnstile on hot links |

## Reliability (no utopian promises)
- `502`/`503` responses come with clear messages when R2 or Drive can't serve.
- Mirror ordering (`sort`) lets admins set R2 mirrors first, external fallbacks second — downloads fail *visibly*, not silently.
- `download_clicks.probe` HEAD checks from the admin storage page verify live availability.
