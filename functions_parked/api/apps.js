// Public software catalog: published applications + their published files.
// Contains NO object keys, NO storage ids beyond download tokens — the only
// thing a visitor receives is /api/dl/<uuid>.
import { guard, json, rateLimit, ApiError } from '../lib/http.js';
import { getConfig } from '../lib/env.js';
import { newSupabase } from '../lib/supabase.js';

export const onRequestGet = guard(async (ctx) => {
  const request = ctx.request;
  rateLimit(request, 'apps', 120);
  const cfg = getConfig(ctx.env);
  const supa = newSupabase(cfg);

  const url = new URL(request.url);
  const slug = url.searchParams.get('slug');

  const apps = await supa.listWhere('applications', {
    filters: { published: 'eq.true', ...(slug ? { slug: `eq.${slug}` } : {}) },
    order: 'sort_order.asc,created_at.desc',
    limit: 200,
  });
  if (slug && apps.length === 0) throw new ApiError(404, 'not_found', 'Application not found.');

  const files = await supa.listWhere('storage_files', {
    filters: { status: 'eq.published', primary_storage: 'neq.unknown' },
    order: 'created_at.desc',
    limit: 500,
  });

  const byApp = new Map();
  for (const f of files) {
    const list = byApp.get(f.application_id) || [];
    list.push(publicFile(f));
    byApp.set(f.application_id, list);
  }

  const data = apps.map((app) => ({
    id: app.id,
    slug: app.slug,
    name: app.name,
    description: app.description,
    version: app.version,
    publisher: app.publisher,
    iconUrl: app.icon_url,
    files: byApp.get(app.id) || [],
  }));

  return json(
    { ok: true, apps: data },
    200,
    { 'Cache-Control': 'public, max-age=30' }
  );
});

function publicFile(f) {
  return {
    id: f.id,
    filename: f.filename,
    fileSize: Number(f.file_size),
    mimeType: f.mime_type,
    version: null,
    downloadCount: Number(f.download_count),
    backupStatus: f.backup_status,
    updatedAt: f.updated_at,
  };
}
