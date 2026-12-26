/**
 * Server-side transcription for imports.
 *
 * While the app is open it uploads each 30-second part to the server; once the
 * upload is done the phone can be locked — the server keeps transcribing, and
 * the results are collected the next time Recapp is open. If the server path
 * isn't available, or a part fails there, that part is transcribed on the phone.
 */
import { api } from "./api";
import { apiFetch, auth } from "./auth";
import { db } from "./db";
import { store } from "./store";
import { wavBlob } from "./audio";
import { applyRemoteSegments, seedRefsFromSegments, transcriber } from "./transcriber";
import type { Piece } from "./types";

const UPLOADS_AT_ONCE = 3;

async function post(body: Record<string, unknown>) {
  const res = await apiFetch("api/jobs", {
    signal: AbortSignal.timeout(30000),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Server error ${res.status}`), { status: res.status });
  return data;
}

let availability: Promise<boolean> | null = null;

// ---------- upload pool ----------
const queue: Piece[] = [];
const queued = new Set<string>();
const active = new Map<string, number>(); // meetingId → uploads queued or running
const waiters = new Map<string, (() => void)[]>();
let running = 0;
const key = (p: Piece) => `${p.meetingId}:${p.index}`;

function settle(meetingId: string) {
  const left = (active.get(meetingId) || 1) - 1;
  if (left > 0) active.set(meetingId, left);
  else {
    active.delete(meetingId);
    (waiters.get(meetingId) || []).forEach((w) => w());
    waiters.delete(meetingId);
  }
}

function pump() {
  while (running < UPLOADS_AT_ONCE && queue.length) {
    const piece = queue.shift()!;
    running++;
    void uploadOne(piece).catch(async () => {
      await db.updatePiece({...piece, state:"pending"});
      transcriber.kick();
    }).finally(() => {
      running--;
      queued.delete(key(piece));
      settle(piece.meetingId);
      transcriber.changed();
      pump();
    });
  }
}

async function uploadOne(piece: Piece) {
  const m = store.get(piece.meetingId);
  const job = m?.remoteJob?.id;
  const pcm = await db.pcm(piece.meetingId, piece.index);
  if (!job || !pcm) {
    await db.updatePiece({ ...piece, state: "pending" });
    transcriber.kick();
    return;
  }
  const body = wavBlob([pcm]);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!navigator.onLine) await new Promise<void>((r) => window.addEventListener("online", () => r(), { once: true }));
      const { url } = await post({ action: "part-url", id: job, idx: piece.index });
      const put = await fetch(url, { signal: AbortSignal.timeout(60000), method: "PUT", headers: { "content-type": "audio/wav", "x-upsert": "true" }, body });
      if (!put.ok) throw new Error(`Upload failed (${put.status})`);
      await post({ action: "part", id: job, idx: piece.index, start: piece.start, duration: piece.duration });
      await db.updatePiece({ ...piece, state: "remote" });
      return;
    } catch (e: any) {
      if (e?.status === 400 || e?.status === 404 || !auth.signedIn) break;
      await new Promise((r) => setTimeout(r, [1500, 4000, 10000, 20000][attempt]));
    }
  }
  // The server couldn't take it: transcribe this part on the phone instead.
  await db.updatePiece({ ...piece, state: "pending" });
  transcriber.kick();
}

export const remote = {
  async available() {
    availability ||= fetch(api("api/jobs?check=1"), {cache:"no-store", signal:AbortSignal.timeout(8000)})
      .then((r) => (r.ok ? r.json() : {}) as Promise<{ configured?: boolean }>)
      .then((d) => !!d.configured)
      .catch(() => false);
    const ok = await availability;
    if (!ok) availability = null;
    return ok;
  },

  /** Starts a server job for this meeting. Returns false to transcribe on the phone instead. */
  async begin(meetingId: string) {
    if (store.get(meetingId)?.remoteJob) return true;
    if (!navigator.onLine || !auth.signedIn || !(await this.available())) return false;
    const id = `m${meetingId}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
    try {
      await post({ action: "create", id, language: store.get(meetingId)?.language || "auto" });
      store.update(meetingId, { remoteJob: { id } });
      return true;
    } catch {
      return false;
    }
  },

  enqueue(piece: Piece) {
    if (queued.has(key(piece))) return;
    queued.add(key(piece));
    active.set(piece.meetingId, (active.get(piece.meetingId) || 0) + 1);
    queue.push(piece);
    pump();
  },

  /** Resolves when every part of this meeting has been handed to the server. */
  drain(meetingId: string) {
    if (!active.get(meetingId)) return Promise.resolve();
    return new Promise<void>((r) => waiters.set(meetingId, [...(waiters.get(meetingId) || []), r]));
  },

  async seal(meetingId: string, total: number) {
    const id = store.get(meetingId)?.remoteJob?.id;
    if (!id) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await post({ action: "seal", id, total });
        store.update(meetingId, (m) => ({ remoteJob: m.remoteJob && { ...m.remoteJob, sealed: true } }));
        jobWatcher.kick();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    // Uploaded sections may still be processed even if closing the job timed out.
    jobWatcher.kick();
  },

  /** After a relaunch: finish uploads that were cut off. */
  async resumeUploads() {
    for (const m of store.all().filter(m => m.status === "processing")) {
      const pieces = (await db.pieces(m.id)).filter((p) => p.state === "uploading");
      for (const p of pieces) {
        if (m.remoteJob) this.enqueue(p);
        else await db.updatePiece({ ...p, state: "pending" });
      }
      if (m.remoteJob && !m.remoteJob.sealed && m.status === "processing" && !(await db.kv("importing:" + m.id))) {
        const all = await db.pieces(m.id);
        if (all.length) void this.drain(m.id).then(() => this.seal(m.id, all.length));
      } else if (!m.remoteJob && !(await db.kv("importing:" + m.id))) {
        await transcriber.finishIfDone(m.id);
      }
    }
    transcriber.kick();
    jobWatcher.kick();
  },
};

// ---------- collecting results ----------
let timer: number | undefined;
let polling = false;
const stalled = new Map<string, number>();
function recordStall(id: string) {
  if (!navigator.onLine || document.hidden || !auth.signedIn) return;
  const since = stalled.get(id) || Date.now();
  stalled.set(id, since);
  if (Date.now() - since > 300000 && store.get(id)?.status === "processing") {
    stalled.delete(id);
    store.update(id, {status:"error", error:"No server progress for five minutes. Retry to check again. Completed parts are kept."});
  }
}

async function poll(meetingId: string) {
  const m = store.get(meetingId);
  const id = m?.remoteJob?.id;
  if (!m || !id) return;
  const pieces = await db.pieces(meetingId);
  const waiting = pieces.filter((p) => p.state === "remote");
  if (!waiting.length) {
    if (!pieces.some((p) => p.state === "uploading")) await transcriber.finishIfDone(meetingId);
    return;
  }
  const after = Math.min(...waiting.map((p) => p.index)) - 1;
  const res = await apiFetch(`api/jobs?id=${encodeURIComponent(id)}&after=${after}`, { cache:"no-store", signal:AbortSignal.timeout(25000) });
  if (res.status === 404) {
    // The server lost the job (e.g. cleaned up): finish on the phone.
    for (const p of waiting) await db.updatePiece({ ...p, state: "pending" });
    store.update(meetingId, { remoteJob: undefined });
    transcriber.kick();
    return;
  }
  if (!res.ok) throw new Error("Status unavailable");
  const st = await res.json();
  let changed = false;
  for (const r of st.results || []) {
    const p = waiting.find((x) => x.index === r.idx);
    if (!p) continue;
    applyRemoteSegments(meetingId, p, r.segments || []);
    await seedRefsFromSegments(meetingId, p, r.segments || []).catch(() => {});
    const saved = store.get(meetingId);
    if (!saved) return;
    await db.completePiece(p, saved);
    changed = true;
  }
  for (const f of st.failed || []) {
    const p = waiting.find((x) => x.index === f.idx);
    if (!p) continue;
    await db.updatePiece({ ...p, state: "pending", attempts: 0, lastError: f.error });
    changed = true;
    transcriber.kick();
  }
  if (changed) {
    stalled.delete(meetingId);
    transcriber.changed();
    await transcriber.finishIfDone(meetingId);
  } else if (m.hasPcm && !active.has(meetingId)) recordStall(meetingId);
}

async function tick() {
  if (polling || !auth.signedIn) return; // signing in kicks the watcher again
  polling = true;
  window.clearTimeout(timer);
  timer = undefined;
  try {
    const list = store.all().filter((m) => m.remoteJob && m.status === "processing");
    if (!list.length) return;
    await Promise.all(list.map(m => poll(m.id).catch(() => { if (m.hasPcm && !active.has(m.id)) recordStall(m.id); })));
    timer = window.setTimeout(() => void tick(), document.hidden ? 20000 : 4000);
  } finally {
    polling = false;
  }
}

export const jobWatcher = {
  kick() {
    void tick();
  },
};

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) jobWatcher.kick();
});
window.addEventListener("online", () => jobWatcher.kick());
