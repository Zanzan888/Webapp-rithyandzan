// Admin sign-out: clears the HttpOnly session cookie.
import { guard, json } from '../../lib/http.js';
import { clearSessionCookie } from '../../lib/auth.js';

export const onRequestPost = guard(async () => {
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
});
