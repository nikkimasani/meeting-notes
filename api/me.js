import { json, options } from './_lib/http.js';
import { ownerOnly } from './_lib/auth.js';

// Lets the app check, right after signing in, that this account can use Recapp.
export const GET = ownerOnly(async (request) => json(request, { ok: true }));
export const OPTIONS = options;
