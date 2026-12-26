import { json } from './http.js';
import { requireUser } from './supabase.js';

// Recapp is a personal app on a Supabase project that other apps share, so a
// valid sign-in isn't enough: the account must be listed in RECAPP_OWNER_IDS
// (Supabase user ids, separated by commas). With none listed, nobody gets in.
const owners = () => (process.env.RECAPP_OWNER_IDS || '').split(',').map(id => id.trim()).filter(Boolean);

const REMEMBER_MS = 60000;
const verified = new Map(); // token → { user, until }

const refuse = (message, status) => Object.assign(new Error(message), { status });

/** The signed-in owner. Throws an error with a status when the request isn't from them. */
export async function requireOwner(request) {
  const allowed = owners();
  if (!allowed.length) throw refuse('Sign-in is not set up on the server. Add RECAPP_OWNER_IDS in Vercel, then redeploy.', 503);
  const token = request.headers.get('authorization') || '';
  const known = verified.get(token);
  if (known && known.until > Date.now()) return known.user;
  let user;
  try { user = await requireUser(request); }
  catch { throw refuse('Your sign-in could not be checked. Please try again shortly.', 503); }
  if (!user?.id) throw refuse('Sign in to Recapp to use this.', 401);
  if (!allowed.includes(user.id)) throw refuse('This account doesn’t have access to Recapp.', 403);
  if (verified.size > 100) verified.clear();
  verified.set(token, { user, until: Date.now() + REMEMBER_MS });
  return user;
}

/** The server calling itself, or Vercel's scheduler. */
export function isServer(request) {
  const secret = process.env.CRON_SECRET;
  return !!secret && request.headers.get('authorization') === `Bearer ${secret}`;
}

/**
 * Runs the handler only for the signed-in owner, or for the server itself.
 * `signIn: true` tells the app this 401 is about its own sign-in, not a rejected provider key.
 */
export function ownerOnly(handler) {
  return async (request) => {
    if (!isServer(request)) {
      try { await requireOwner(request); }
      catch (error) { return json(request, { error: error.message, signIn: true }, error.status || 503); }
    }
    return handler(request);
  };
}
