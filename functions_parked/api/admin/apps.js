// Admin applications CRUD (the `applications` table the storage_files table
// is connected to). GET list, POST create/update by slug, DELETE by id.
import { guard, json, ApiError, clientIP } from '../../lib/http.js';
import { adminGuard } from '../../lib/auth.js';
import { newSupabase } from '../../lib/supabase.js';
import { audit } from '../../lib/audit.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  const apps = await supa.listWhere('applications', { order: 'sort_order.asc,created_at.desc', limit: 500 });
  const files = await supa.listWhere('storage_files', { select: 'id,application_id,status,file_size', limit: 1000 });
  const totals = new Map();
  for (const f of files) {
    const t = totals.get(f.application_id) || { files: 0, published: 0, bytes: 0 };
    t.files++; if (f.status === 'published') t.published++; t.bytes += Number(f.file_size || 0);
    totals.set(f.application_id, t);
  }
  return json({
    ok: true,
    apps: apps.map((a) => ({ ...a, ...totals.get(a.id) && { stats: totals.get(a.id) } })),
  });
});

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const { request, env } = ctx;
  const supa = newSupabase(cfg);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new ApiError(400, 'bad_json', 'Send a JSON application payload.');
  const slug = String(body.slug ?? '').toLowerCase().trim();
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) {
    throw new ApiError(400, 'invalid_slug', 'slug must be 1-80 chars: lowercase letters, digits, dashes.');
  }
  const name = String(body.name ?? '').trim();
  if (name.length < 2 || name.length > 120) throw new ApiError(400, 'invalid_name', 'name must be 2-120 chars.');

  const payload = {
    slug,
    name,
    description: String(body.description || '').slice(0, 2000) || null,
    version: String(body.version || '').slice(0, 60) || null,
    publisher: String(body.publisher || '').slice(0, 120) || null,
    icon_url: String(body.icon_url || '').slice(0, 400) || null,
    published: body.published !== false,
    sort_order: Number.isFinite(Number(body.sort_order)) ? Number(body.sort_order) : 100,
  };

  let app;
  if (body.id) {
    const rows = await supa.update('applications', payload, { id: `eq.${body.id}` });
    app = rows && rows[0];
    if (!app) throw new ApiError(404, 'not_found', 'Application not found.');
    await audit(supa, { action: 'app_updated', entityType: 'application', entityId: app.id, detail: { slug }, ip: clientIP(request) });
  } else {
    app = await supa.insert('applications', payload, { upsert: true, onConflict: 'slug' });
    if (Array.isArray(app)) app = app[0];
    await audit(supa, { action: 'app_created', entityType: 'application', entityId: app.id, detail: { slug }, ip: clientIP(request) });
  }
  return json({ ok: true, app });
});
