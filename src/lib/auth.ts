/**
 * Sign-in for the server features (transcription, notes, chat, notetaker).
 * Meetings themselves stay on this device and never need a sign-in.
 */
import { useSyncExternalStore } from "react";
import { api } from "./api";

// Public values: the key only identifies the project, it grants nothing on its own.
const SUPABASE = "https://bazjlrualnmbanmhiuau.supabase.co";
const PUBLIC_KEY = "sb_publishable_ez3TVctnbFIUHqr_dMOUeQ_5WpsYEHs";
const KEY = "recapp-session";
const EARLY = 60; // renew this many seconds before the session runs out

type Session = { access: string; refresh: string; expires: number; email: string };

export class SignInNeeded extends Error {
  status = 401;
  constructor(message = "Sign in to Recapp in Settings to use this.") {
    super(message);
  }
}

const listeners = new Set<() => void>();
let memory: Session | null = read();

function read(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || "null");
    return s?.access && s?.refresh ? s : null;
  } catch {
    return null;
  }
}
function save(next: Session | null) {
  memory = next;
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
  } catch {
    /* private browsing: stays signed in until the app closes */
  }
  listeners.forEach((l) => l());
}
// Signing in or out in another tab counts here too.
window.addEventListener("storage", (e) => {
  if (e.key !== KEY && e.key !== null) return;
  memory = read();
  listeners.forEach((l) => l());
});

function supabase(path: string, body: unknown, token?: string) {
  return fetch(`${SUPABASE}/auth/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: PUBLIC_KEY, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
}
const toSession = (d: any, email = ""): Session => ({
  access: d.access_token,
  refresh: d.refresh_token,
  expires: Math.floor(Date.now() / 1000) + (Number(d.expires_in) || 3600),
  email: d.user?.email || email,
});

/** Renews the session once, even when several requests or tabs ask at the same time. */
let renewing: Promise<void> | null = null;
function renew(stale: string) {
  const run = async () => {
    const current = read() || memory;
    if (!current || current.access !== stale) {
      memory = current; // another tab already renewed it, or signed out
      return;
    }
    const res = await supabase("token?grant_type=refresh_token", { refresh_token: current.refresh });
    const renewed = res.ok ? toSession(await res.json(), current.email) : null;
    if (memory?.access !== stale) {
      // Signed out (or in as someone else) while this was on its way: that choice wins.
      if (renewed) void supabase("logout?scope=local", {}, renewed.access).catch(() => {});
      return;
    }
    if (renewed) return save(renewed);
    if (res.status >= 500 || res.status === 429) throw new Error("Your sign-in couldn't be renewed. Please try again shortly.");
    save(null);
  };
  renewing ||= (navigator.locks ? navigator.locks.request("recapp-session", run) : run()).finally(() => (renewing = null)) as Promise<void>;
  return renewing;
}

async function token() {
  if (memory && memory.expires - EARLY < Date.now() / 1000) await renew(memory.access);
  if (!memory) throw new SignInNeeded();
  return memory.access;
}

/** fetch() for Recapp's own server, with your sign-in attached. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const access = await token();
    const res = await fetch(api(path), { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${access}` } });
    if (res.status !== 401 && res.status !== 403) return res;
    // A 401 can also come from a transcription or AI provider: only act on our own.
    const { signIn, error } = await res.clone().json().catch(() => ({}));
    if (!signIn) return res;
    if (res.status === 401 && attempt === 0) {
      await renew(access);
      continue;
    }
    if (memory?.access === access) save(null);
    throw new SignInNeeded(res.status === 403 ? error : undefined);
  }
}

export const auth = {
  get signedIn() {
    return !!memory;
  },
  get email() {
    return memory?.email || "";
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  whenSignedIn() {
    if (memory) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const off = auth.subscribe(() => {
        if (!memory) return;
        off();
        resolve();
      });
    });
  },
  async signIn(email: string, password: string) {
    let res: Response;
    try {
      res = await supabase("token?grant_type=password", { email: email.trim(), password });
    } catch {
      throw new Error("Couldn't reach the sign-in service. Check your connection and try again.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 429) throw new Error("Too many tries. Wait a minute, then try again.");
      if (res.status >= 500) throw new Error("The sign-in service isn't responding. Please try again shortly.");
      throw new Error(data.error_code === "email_not_confirmed" ? "Confirm this email address first, then sign in." : "That email and password don't match.");
    }
    // Other apps share these accounts, so check this one is allowed before keeping it.
    const session = toSession(data, email.trim());
    const check = await fetch(api("api/me"), { headers: { authorization: `Bearer ${session.access}` }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (check?.status === 401 || check?.status === 403) {
      void supabase("logout?scope=local", {}, session.access).catch(() => {});
      throw new Error("This account doesn't have access to Recapp.");
    }
    save(session);
  },
  /** Signs out here only. Meetings stay on this device. */
  signOut() {
    const access = memory?.access;
    save(null);
    if (access) void supabase("logout?scope=local", {}, access).catch(() => {});
  },
};

export const useSignedIn = () => useSyncExternalStore(auth.subscribe, () => auth.signedIn);
