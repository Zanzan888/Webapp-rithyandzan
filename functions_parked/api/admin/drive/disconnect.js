// POST /api/admin/drive/disconnect — forget the stored Drive account.
// Stored backup files in Drive are left in place (you can delete them from
// the Files tab while the connection still works).
import { guard, json, clientIP } from '../../../lib/http.js';
import { adminGuard } from '../../../lib/auth.js';
import { newSupabase } from '../../../lib/supabase.js';
import { disconnectDrive } from '../../../lib/drive.js';
import { audit } from '../../../lib/audit.js';

export const onRequestPost = guard(async (ctx) => {
  const cfg = await adminGuard(ctx);
  const supa = newSupabase(cfg);
  await disconnectDrive(supa);
  await supa
    .update('storage_files', { backup_error: 'Drive account disconnected — reconnect to resume backups.' }, { backup_status: 'eq.uploading' })
    .catch(() => {});
  await audit(supa, { action: 'drive_disconnected', entityType: 'drive_account', ip: clientIP(ctx.request) });
  return json({ ok: true });
});
