// GET /api/admin/drive/callback — Google redirects here after consent.
// Verifies state cookie + admin session, exchanges the auth code, stores the
// refresh token AES-256-GCM encrypted in Supabase, and returns to the
// dashboard. This endpoint only exists server-side; the secret never leaves.
import { html, parseCookies, ApiError, clientIP } from '../../../lib/http.js';
import { getConfig } from '../../../lib/env.js';
import { getAdmin } from '../../../lib/auth.js';
import { newSupabase } from '../../../lib/supabase.js';
import { exchangeAuthCode, saveDriveAccount, driveAbout } from '../../../lib/drive.js';
import { audit } from '../../../lib/audit.js';

export const onRequestGet = guard(async (ctx) => {
  const cfg = getConfig(ctx.env);
  const request = ctx.request;
  const supa = newSupabase(cfg);
  const url = new URL(request.url);

  const session = await getAdmin(cfg, request);

  const cookies = parseCookies(request);
  const stateCookie = cookies['zansoft_oauth'];
  const stateQuery = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  const done = (ok, message) =>
    Response.redirect(`${url.origin}/admin.html#drive=${ok ? 'connected' : 'failed'}&msg=${encodeURIComponent(message)}`, 302);

  if (error) return done(false, `Google returned: ${error}`);
  if (!session) return done(false, 'Admin session expired — sign in and retry.');
  if (!stateQuery || !stateCookie || stateCookie !== stateQuery) {
    return done(false, 'OAuth state mismatch — restart the connection from the dashboard.');
  }

  const code = url.searchParams.get('code');
  if (!code) return done(false, 'Google did not return an access code.');

  const tokens = await exchangeAuthCode(cfg, code, url.origin);
  if (!tokens.refresh_token) {
    return done(false, 'Google did not issue a refresh token. Remove app access at myaccount.google.com/permissions and retry with prompt=consent.');
  }

  const about = await driveAbout(tokens.access_token).catch(() => null);
  const email = about?.user?.emailAddress ?? null;
  const displayName = about?.user?.displayName ?? null;

  await saveDriveAccount(supa, cfg, {
    email,
    displayName,
    scope: tokens.scope,
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token,
    expiresIn: tokens.expires_in,
    rootFolder: cfg.DRIVE_ROOT_FOLDER_ID,
  });

  await audit(supa, { action: 'drive_connected', entityType: 'drive_account', detail: { email }, ip: clientIP(request) });
  return done(true, `Connected as ${email ?? 'Google Drive account'}`);
});
