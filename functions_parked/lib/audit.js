// Audit trail: every privileged admin action is recorded in Supabase.

export async function audit(supabase, { action, entityType, entityId, detail, ip }) {
  try {
    await supabase.insert('admin_audit_log', {
      action,
      entity_type: entityType ?? null,
      entity_id: entityId ?? null,
      detail: detail ?? null,
      ip: ip ?? null,
    });
  } catch (e) {
    console.error('[zansoft] audit log failed', e.message);
  }
}
