import { remote } from "./remote";
import { db } from "./db";
import { newMeeting, store } from "./store";
import { Waveform } from "./peaks";
import { RATE, decodeToPcm } from "./audio";
import { transcriber } from "./transcriber";

const PIECE = 30 * RATE;
const progress = new Map<string, number>();
const listeners = new Set<() => void>();
export const importProgress = {
  get: (id: string) => progress.get(id),
  subscribe: (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
const setProgress = (id: string, v: number | undefined) => {
  if (v === undefined) progress.delete(id);
  else progress.set(id, v);
  listeners.forEach((l) => l());
};

/** Cuts decoded audio into 30 s pieces and queues them for transcription. */
async function feedPieces(meetingId: string, blob: Blob, resume = false) {
  let buf: Int16Array[] = [];
  let len = 0;
  let index = 0;
  let start = 0;
  const peaks: number[] = [];
  const waveform = new Waveform();
  // Transcribe on the server when it's available, so the phone can be locked after upload.
  const onServer = await remote.begin(meetingId);
  // Resuming: parts already saved are kept; skip that much audio.
  let skip = 0;
  if (resume) {
    const saved = (await db.pieces(meetingId)).sort((a, b) => a.index - b.index);
    index = saved.length ? saved[saved.length - 1].index + 1 : 0;
    start = saved.reduce((end, p) => Math.max(end, p.start + p.duration), 0);
    skip = Math.round(start * RATE);
  }
  const flush = async () => {
    if (!len) return;
    const data = new Int16Array(len);
    let o = 0;
    for (const b of buf) {
      data.set(b, o);
      o += b.length;
    }
    buf = [];
    len = 0;
    const piece = { meetingId, index: index++, start, duration: data.length / RATE, state: onServer ? ("uploading" as const) : ("pending" as const), attempts: 0 };
    await db.savePiece(piece, data);
    start += data.length / RATE;
    if (onServer) remote.enqueue(piece);
    else transcriber.kick();
  };
  await decodeToPcm(
    blob,
    async (pcm) => {
      waveform.append(pcm, peaks);
      let offset = 0;
      if (skip > 0) {
        offset = Math.min(skip, pcm.length);
        skip -= offset;
      }
      while (offset < pcm.length) {
        const take = Math.min(PIECE - len, pcm.length - offset);
        buf.push(pcm.subarray(offset, offset + take).slice());
        len += take;
        offset += take;
        if (len >= PIECE) await flush();
      }
    },
    (f) => setProgress(meetingId, f),
  );
  await flush();
  waveform.flush(peaks);
  store.update(meetingId, { peaks, duration: start, hasPcm: true });
  if (onServer) {
    // Parts saved before a relaunch that never reached the server.
    for (const p of await db.pieces(meetingId)) if (p.state === "uploading") remote.enqueue(p);
    await remote.drain(meetingId);
    await remote.seal(meetingId, index);
  }
}

/** "Call with Lee, Sam-20261204_075639-Meeting Recording.mp4" → title + start time. */
export function parseFileName(name: string, lastModified?: number) {
  let title = name.replace(/\.[^.]+$/, "");
  let when: Date | null = null;
  const teams = title.match(/^(.*?)[-_ ]+(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:[-_ ]+Meeting Recording)?$/i);
  const zoom = title.match(/^GMT(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_(.*)$/i);
  if (teams) {
    title = teams[1].trim();
    when = new Date(+teams[2], +teams[3] - 1, +teams[4], +teams[5], +teams[6], +teams[7]);
  } else if (zoom) {
    when = new Date(Date.UTC(+zoom[1], +zoom[2] - 1, +zoom[3], +zoom[4], +zoom[5], +zoom[6]));
    title = zoom[7].replace(/_/g, " ").replace(/\s*Recording\s*$/i, "").trim() || "Zoom call";
  }
  title = title.replace(/[_]+/g, " ").replace(/\s{2,}/g, " ").trim() || "Imported recording";
  if (when && isNaN(+when)) when = null;
  return { title, createdAt: (when || new Date(lastModified || Date.now())).toISOString() };
}

const KEEP_ORIGINAL_MAX = 300 * 1024 * 1024;

export async function importFile(file: File) {
  const parsed = parseFileName(file.name, file.lastModified);
  const m = newMeeting({
    title: parsed.title,
    titleIsAuto: true,
    status: "processing",
    source: "import",
    createdAt: parsed.createdAt,
    hasPcm: false,
  });
  const key = `${m.id}:original`;
  const keep = file.size <= KEEP_ORIGINAL_MAX;
  await store.add({ ...m, audioFiles: keep ? [{ name: file.name, type: file.type || "audio/mpeg", key }] : [] });
  if (keep) {
    try {
      // Stored as a Blob so a big file is never copied into memory.
      await db.saveAudio(key, file, file.type || "audio/mpeg");
    } catch {
      store.update(m.id, {audioFiles: []});
    }
  }
  void runDecode(m.id, file);
  return m.id;
}

/** Transcribes audio that was imported or migrated but never processed. */
export async function processStoredAudio(meetingId: string, resume = false) {
  const m = store.get(meetingId);
  const file = m?.audioFiles[0];
  if (!m || !file) return;
  const blob = (await db.audio(file.key)) || (await db.chunkedAudio(file.key));
  if (!blob) {
    store.update(meetingId, { status: "error", error: "The audio for this meeting is no longer on this device." });
    return;
  }
  if (resume) {
    store.update(meetingId, { status: "processing", error: undefined });
  } else {
    await db.clearPieces(meetingId);
    store.update(meetingId, {remoteJob: undefined});
    store.update(meetingId, { status: "processing", error: undefined, segments: [] });
  }
  void runDecode(meetingId, blob, resume);
}

async function runDecode(meetingId: string, blob: Blob, resume = false) {
  setProgress(meetingId, 0);
  transcriber.hold(meetingId);
  try {
    await db.setKv("importing:" + meetingId, true);
    await feedPieces(meetingId, blob, resume);
    transcriber.release(meetingId);
    await db.setKv("importing:" + meetingId, null);
    await transcriber.finishIfDone(meetingId);
  } catch (e: any) {
    transcriber.release(meetingId);
    await db.setKv("importing:" + meetingId, null).catch(() => {});
    store.update(meetingId, { status: "error", error: friendlyDecodeError(e) });
  } finally {
    transcriber.release(meetingId);
    setProgress(meetingId, undefined);
  }
}

/** An import that was cut off (app closed, phone locked too long) starts over on next launch. */
export async function resumeInterruptedImports() {
  for (const m of store.all().filter((x) => (x.source === "import" || x.source === "migrated") && x.status === "processing")) {
    if (progress.has(m.id) || !(await db.kv("importing:" + m.id))) continue;
    if (m.audioFiles[0]) await processStoredAudio(m.id, true);
    else {
      await db.setKv("importing:" + m.id, null);
      store.update(m.id, { status: "error", error: "The import stopped before it finished. Import the file again and keep the app open until it's done." });
    }
  }
}

function friendlyDecodeError(e: any) {
  const msg = String(e?.message || "");
  if (!msg || /decoding failed|unable to decode|encodingerror|decode audio data/i.test(msg) || e?.name === "EncodingError")
    return "This phone couldn't read the audio in this file. Try sharing it as an M4A or MP3, or import it from a computer.";
  return msg;
}
