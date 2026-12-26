import { apiFetch, auth, SignInNeeded } from "./auth";
import { db } from "./db";
import { store, uid } from "./store";
import { RATE, wavBlob, wavDataUrl } from "./audio";
import { generateNotes } from "./ai";
import type { Piece, Segment } from "./types";

type Ref = { id: string; dataUrl: string };
const MAX_ATTEMPTS = 6;
const AT_ONCE = 3; // parts transcribed at the same time
const BACKOFF = [0, 3, 8, 20, 45, 90];
const listeners = new Set<() => void>();
let running = false;
let timer: number | undefined;

const held = new Set<string>();

export const transcriber = {
  kick() {
    if (!running) void loop();
    else wake?.();
  },
  /** Something about the parts changed (uploads, server results): refresh progress. */
  changed() {
    emit();
  },
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  async transcribeSaved(id: string) {
    const m = store.get(id);
    if (!m || m.status !== "ready" || m.segments.length || held.has(id)) return;
    held.add(id);
    try {
      const keys = await db.keys("pcm", IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      if (!keys.length) throw new Error("No audio sections found.");
      let start = 0;
      const pieces: Piece[] = [];
      for (const key of keys) {
        const index = Number((key as IDBValidKey[])[1]);
        const data = await db.pcm(id,index);
        if (!data?.length) throw new Error("A saved section is missing.");
        const duration = data.length / RATE;
        pieces.push({meetingId:id, index, start, duration, state:"pending", attempts:0});
        start += duration;
      }
      await db.queuePieces(pieces);
      store.update(id, {status:"processing", duration:start, remoteJob:undefined, notesError:undefined});
    } finally { held.delete(id); }
    this.kick();
  },
  /** Re-queues failed pieces for a meeting. */
  async retry(meetingId: string) {
    const pieces = await db.pieces(meetingId);
    for (const p of pieces.filter((p) => p.state === "failed"))
      await db.updatePiece({ ...p, state: "pending", attempts: 0, notBefore: undefined, lastError: undefined });
    store.update(meetingId, { status: "processing", error: undefined });
    this.kick();
    await this.finishIfDone(meetingId);
  },
  /** Called when capture/import has finished feeding pieces. */
  /** While a file is still being read, more pieces are coming: don't call it finished. */
  hold(meetingId: string) {
    held.add(meetingId);
  },
  release(meetingId: string) {
    held.delete(meetingId);
  },
  async finishIfDone(meetingId: string) {
    const m = store.get(meetingId);
    if (!m || m.status === "recording" || held.has(meetingId)) return;
    const pieces = await db.pieces(meetingId);
    if (pieces.some((p) => p.state === "pending" || p.state === "uploading" || p.state === "remote")) return;
    const failed = pieces.filter((p) => p.state === "failed");
    if (failed.length) {
      store.update(meetingId, {
        status: "error",
        error: `${failed.length} of ${pieces.length} parts could not be transcribed${failed[0].lastError ? `: ${failed[0].lastError}` : ""}. Your audio is saved — tap Retry.`,
      });
      return;
    }
    if (m.status === "processing" && pieces.length && store.get(meetingId)?.status === "processing") {
      store.update(meetingId, { status: "ready", error: undefined });
      if (m.segments.length) void generateNotes(meetingId);
      else store.update(meetingId, { notesError: "No speech was detected in this recording." });
    }
  },
};

const emit = () => listeners.forEach((l) => l());

const inFlight = new Set<string>();
let wake: (() => void) | null = null;
const pieceKey = (p: Piece) => `${p.meetingId}:${p.index}`;

function sleep(ms: number) {
  return new Promise<void>((r) => {
    wake = () => {
      wake = null;
      window.clearTimeout(timer);
      r();
    };
    timer = window.setTimeout(() => wake?.(), ms);
  });
}

async function loop() {
  running = true;
  try {
    for (;;) {
      if (!navigator.onLine) {
        await new Promise<void>((r) => window.addEventListener("online", () => r(), { once: true }));
        continue;
      }
      if (!auth.signedIn) {
        // Recordings wait on this device until you sign in.
        await auth.whenSignedIn();
        continue;
      }
      const pending = (await db.pendingPieces()).filter((p) => !inFlight.has(pieceKey(p)));
      if (!pending.length && !inFlight.size) break;
      const now = Date.now();
      let started = 0;
      const serial = new Set<string>();
      for (const p of pending) {
        if (inFlight.size >= AT_ONCE) break;
        if (serial.has(p.meetingId) || (p.notBefore && p.notBefore > now)) continue;
        // Until a meeting has voice samples of its speakers, do its parts one at a time
        // so every part can be matched to the same people.
        const busySameMeeting = [...inFlight].some((k) => k.startsWith(p.meetingId + ":"));
        if (busySameMeeting && !((await db.kv<Ref[]>("refs:" + p.meetingId)) || []).length) {
          if ([...inFlight].some(k => k.startsWith(p.meetingId + ":"))) {
            serial.add(p.meetingId);
            continue;
          }
        }
        inFlight.add(pieceKey(p));
        started++;
        void processPiece(p)
          .catch((e) => db.updatePiece({...p, state:"failed", lastError: e.message})
            .then(() => transcriber.finishIfDone(p.meetingId))
            .catch(() => store.update(p.meetingId, {status:"error", error:"Could not save the transcript. Check storage and retry."})))
          .finally(() => {
            inFlight.delete(pieceKey(p));
            emit();
            wake?.();
          });
      }
      if (!started && (inFlight.size || pending.every(p => p.notBefore && p.notBefore > now))) {
        const waitFor = pending.filter((p) => p.notBefore && p.notBefore > now).map((p) => p.notBefore! - now);
        await sleep(inFlight.size ? 30000 : Math.max(500, Math.min(30000, ...(waitFor.length ? waitFor : [1000]))));
      }
    }
  } finally {
    running = false;
    window.clearTimeout(timer);
  }
}

async function processPiece(piece: Piece) {
  const meeting = store.get(piece.meetingId);
  const pcm = await db.pcm(piece.meetingId, piece.index);
  if (!meeting || !pcm) {
    await db.updatePiece({ ...piece, state: "failed", lastError: "Audio for this part is missing." });
    await transcriber.finishIfDone(piece.meetingId);
    return;
  }
  const refs = ((await db.kv<Ref[]>("refs:" + piece.meetingId)) || []).slice(0, 4);
  const form = new FormData();
  form.append("audio", new File([wavBlob([pcm])], `part-${piece.index}.wav`, { type: "audio/wav" }));
  form.append("language", meeting.language || "auto");
  if (refs.length) {
    form.append("knownSpeakerNames", JSON.stringify(refs.map((r) => r.id)));
    form.append("knownSpeakerReferences", JSON.stringify(refs.map((r) => r.dataUrl)));
  }
  let data: any;
  try {
    const res = await apiFetch("api/transcribe", { method: "POST", body: form, signal: AbortSignal.timeout(300000) });
    data = await res.json();
    if (res.ok && !Array.isArray(data.segments) && typeof data.text !== "string" && typeof data.transcript !== "string") throw new Error("Invalid transcript response");
    if (!res.ok) throw Object.assign(new Error(data.error || `Server error ${res.status}`), { status: res.status });
  } catch (e: any) {
    if (e instanceof SignInNeeded) {
      await db.updatePiece({ ...piece, state: "pending" }); // doesn't count as a failed attempt
      return;
    }
    const attempts = piece.attempts + 1;
    const permanent = e.status === 400 || e.status === 413;
    const next = {
      ...piece,
      attempts,
      lastError: e.message || "Network error",
      state: permanent || attempts >= MAX_ATTEMPTS ? ("failed" as const) : ("pending" as const),
      notBefore: Date.now() + (BACKOFF[attempts] || 90) * 1000,
    };
    await db.updatePiece(next);
    if (next.state === "failed") void transcriber.finishIfDone(piece.meetingId);
    return;
  }

  // Map the service's speaker labels onto stable ids for this meeting.
  const known = new Set(refs.map((r) => r.id));
  const current = store.get(piece.meetingId)!;
  const speakers = { ...current.speakers };
  const labelMap = new Map<string, string>();
  const nextId = () => `S${Object.keys(speakers).length + 1}`;
  const raw: { speaker: string; text: string; start: number; end: number }[] =
    Array.isArray(data.segments) && data.segments.length
      ? data.segments
      : String(data.text || data.transcript || "").trim()
        ? [{ speaker: "?", text: String(data.text || data.transcript).trim(), start: 0, end: piece.duration }]
        : [];
  const segments: Segment[] = [];
  for (const s of raw) {
    const text = String(s.text || "").trim();
    if (!text) continue;
    let id: string;
    if (known.has(s.speaker)) id = s.speaker;
    else if (s.speaker === "?") id = lastSpeaker(current.segments) || "S1";
    else {
      if (!labelMap.has(s.speaker)) {
        const fresh = Object.keys(speakers).length < 8 ? nextId() : lastSpeaker(current.segments) || "S1";
        labelMap.set(s.speaker, fresh);
      }
      id = labelMap.get(s.speaker)!;
    }
    if (!speakers[id]) speakers[id] = `Speaker ${id.slice(1)}`;
    segments.push({
      id: uid(),
      speaker: id,
      text,
      start: round(piece.start + (Number(s.start) || 0)),
      end: round(piece.start + (Number(s.end) || Number(s.start) || 0)),
    });
  }

  // Claim the new speaker ids right away, so parts finishing at the same time can't reuse them.
  store.update(piece.meetingId, (m) => ({ speakers: { ...speakers, ...m.speakers } }));

  // Save a short voice sample for each new speaker so later parts keep the same label.
  if (refs.length < 4 && labelMap.size) {
    const updated = [...refs];
    for (const [label, id] of labelMap) {
      if (updated.length >= 4 || updated.some((r) => r.id === id)) continue;
      const theirs = raw
        .filter((s) => s.speaker === label)
        .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0 }))
        .sort((a, b) => b.end - b.start - (a.end - a.start))[0];
      if (!theirs || theirs.end - theirs.start < 2) continue;
      const from = Math.floor(theirs.start * RATE);
      const to = Math.min(pcm.length, from + Math.floor(Math.min(8, theirs.end - theirs.start) * RATE));
      try {
        updated.push({ id, dataUrl: await wavDataUrl(pcm.slice(from, to)) });
      } catch {
        /* ignore */
      }
    }
    // Another part may have saved samples meanwhile: keep both.
    const latest = (await db.kv<Ref[]>("refs:" + piece.meetingId)) || [];
    const merged = [...latest, ...updated.filter((r) => !latest.some((l) => l.id === r.id))].slice(0, 4);
    await db.setKv("refs:" + piece.meetingId, merged);
  }

  store.update(piece.meetingId, (m) => ({
    speakers: { ...speakers, ...m.speakers },
    segments: applyMarks(
      mergeAdjacent([...m.segments.filter((x) => x.start < piece.start || x.start >= piece.start + piece.duration), ...segments]),
      m.marks || [],
    ),
  }));
  const saved = store.get(piece.meetingId);
  if (saved) await db.completePiece({ ...piece, attempts: piece.attempts + 1 }, saved);
  await transcriber.finishIfDone(piece.meetingId);
}

/** Turns "highlight" taps made while recording into highlighted lines. */
export function applyMarks(segs: Segment[], marks: number[]) {
  if (!marks.length) return segs;
  return segs.map((s) =>
    !s.highlight && marks.some((t) => t >= s.start - 1 && t <= s.end + 4) ? { ...s, highlight: true } : s,
  );
}

const round = (n: number) => Math.round(n * 100) / 100;
const lastSpeaker = (segs: Segment[]) => segs[segs.length - 1]?.speaker;

/** Sort by time and join very short consecutive lines from the same speaker. */
function mergeAdjacent(list: Segment[]) {
  const sorted = list.sort((a, b) => a.start - b.start);
  const out: Segment[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.speaker === s.speaker &&
      !prev.highlight &&
      !s.highlight &&
      !prev.comment &&
      !s.comment &&
      s.start - prev.end < 1.5 &&
      prev.text.length + s.text.length < 420
    ) {
      out[out.length - 1] = { ...prev, text: prev.text + " " + s.text, end: s.end };
    } else out.push(s);
  }
  return out;
}

export async function pieceStats(meetingId: string) {
  const pieces = await db.pieces(meetingId);
  return {
    total: pieces.length,
    done: pieces.filter((p) => p.state === "done").length,
    failed: pieces.filter((p) => p.state === "failed").length,
    pending: pieces.filter((p) => p.state === "pending").length,
    uploading: pieces.filter((p) => p.state === "uploading").length,
    remote: pieces.filter((p) => p.state === "remote").length,
  };
}

/** Adds lines the server transcribed for one part (times are already meeting-relative). */
export function applyRemoteSegments(meetingId: string, piece: Piece, segs: { speaker: string; text: string; start: number; end: number }[]) {
  const segments: Segment[] = segs
    .filter((s) => String(s.text || "").trim())
    .map((s) => ({ id: uid(), speaker: String(s.speaker || "S1"), text: String(s.text).trim(), start: round(Number(s.start) || 0), end: round(Number(s.end) || 0) }));
  store.update(meetingId, (m) => {
    const speakers = { ...m.speakers };
    for (const s of segments) if (!speakers[s.speaker]) speakers[s.speaker] = `Speaker ${s.speaker.slice(1)}`;
    return {
      speakers,
      segments: applyMarks(
        mergeAdjacent([...m.segments.filter((x) => x.start < piece.start || x.start >= piece.start + piece.duration), ...segments]),
        m.marks || [],
      ),
    };
  });
}

/**
 * Saves short voice samples of the speakers in a part the server transcribed,
 * cut from the phone's own copy of the audio — so if a later part has to be
 * transcribed on the phone, the same people keep the same labels.
 */
export async function seedRefsFromSegments(meetingId: string, piece: Piece, segs: { speaker: string; start: number; end: number }[]) {
  const refs = (await db.kv<Ref[]>("refs:" + meetingId)) || [];
  const missing = [...new Set(segs.map((s) => s.speaker))].filter((id) => !refs.some((r) => r.id === id));
  if (refs.length >= 4 || !missing.length) return;
  const pcm = await db.pcm(meetingId, piece.index);
  if (!pcm) return;
  const added: Ref[] = [];
  for (const id of missing) {
    if (refs.length + added.length >= 4) break;
    const best = segs.filter((s) => s.speaker === id).sort((a, b) => b.end - b.start - (a.end - a.start))[0];
    if (!best || best.end - best.start < 2) continue;
    const from = Math.floor((best.start - piece.start) * RATE);
    const to = Math.min(pcm.length, from + Math.floor(Math.min(8, best.end - best.start) * RATE));
    if (from < 0 || to - from < 2 * RATE) continue;
    added.push({ id, dataUrl: await wavDataUrl(pcm.slice(from, to)) });
  }
  if (!added.length) return;
  const latest = (await db.kv<Ref[]>("refs:" + meetingId)) || [];
  await db.setKv("refs:" + meetingId, [...latest, ...added.filter((a) => !latest.some((l) => l.id === a.id))].slice(0, 4));
}
