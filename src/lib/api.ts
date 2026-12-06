/**
 * Where the server lives. On its own address the app uses its own /api.
 * Inside the toolbox (served from <toolbox>/recapp/) it calls the Vercel
 * server directly, so long requests never pass through a proxy.
 */
const SERVER = "https://meeting-notes-eta-ecru.vercel.app/";
const OWN_HOSTS = /(^|\.)meeting-notes-cloudflare\.pages\.dev$|(^|\.)meeting-notes-eta-ecru\.vercel\.app$|^localhost$|^127\.0\.0\.1$/;

export function api(path: string) {
  const clean = path.replace(/^\/+/, "");
  if (OWN_HOSTS.test(location.hostname)) return "/" + clean;
  return SERVER + clean;
}

/** True when another app (the toolbox) shows Recapp inside a frame. */
export const embedded = (() => {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
})();
