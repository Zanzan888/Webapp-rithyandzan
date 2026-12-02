// Minimal typed wrapper around Supabase REST (PostgREST) using the
// service_role key. This key NEVER leaves the server — the browser only talks
// to our Pages Functions. Large files never pass through Supabase at all.

export class Supa {
  constructor(cfg) {
    this.base = `${cfg.SUPABASE_URL}/rest/v1`;
    this.key = cfg.SUPABASE_SERVICE_ROLE_KEY;
  }

  async #call(path, { method = 'GET', body, prefer, searchParams } = {}) {
    const url = new URL(`${this.base}/${path}`);
    if (searchParams) for (const [k, v] of Object.entries(searchParams)) url.searchParams.set(k, v);
    const headers = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Supabase ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  list(view, params = {}) {
    return this.#call(view, { searchParams: { select: '*', limit: String(params.limit ?? 500), ...params } });
  }

  listWhere(view, params = {}) {
    const { filters = {}, ...rest } = params;
    const qs = { select: '*', ...rest };
    for (const [col, opVal] of Object.entries(filters)) {
      const [op, val] = opVal.split('.');
      qs[col] = `${op}.${val}`;
    }
    return this.#call(view, { searchParams: qs });
  }

  async one(view, filters = {}) {
    const rows = await this.#call(view, { searchParams: { select: '*', ...filters, limit: '1' } });
    return rows && rows[0] ? rows[0] : null;
  }

  insert(table, row, { upsert = false, onConflict } = {}) {
    const prefer = upsert ? `return=representation${onConflict ? `,resolution=merge-duplicates` : ''}` : 'return=representation';
    const searchParams = onConflict ? { 'on_conflict': onConflict } : undefined;
    return this.#call(table, { method: 'POST', body: row, prefer, searchParams });
  }

  async update(table, patch, filters = {}) {
    const qs = { ...filters };
    const res = await this.#call(table, { method: 'PATCH', body: { ...patch, updated_at: new Date().toISOString() }, prefer: 'return=representation', searchParams: qs });
    return res;
  }

  delete(table, filters = {}) {
    return this.#call(table, { method: 'DELETE', searchParams: filters });
  }

  rpc(fn, args) {
    return this.#call(`rpc/${fn}`, { method: 'POST', body: args, prefer: 'return=representation' });
  }
}

export function newSupabase(cfg) {
  return new Supa(cfg);
}
