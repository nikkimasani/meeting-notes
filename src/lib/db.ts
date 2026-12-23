import { wavHeader } from "./audio";
import type { Meeting, Piece } from "./types";

// One database for everything. ArrayBuffers (not Blobs) are stored because
// Safari has a long history of losing Blobs written to IndexedDB.
const DB_NAME = "said-and-done-v2";
const VERSION = 1;

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      opening = null;
      reject(e);
    };
    // Safari can leave an open request pending forever (another Recapp tab holding an
    // older connection, or storage unavailable in this context). Don't wait forever.
    const timer = setTimeout(() => fail(new Error("Storage didn't open. Close other Recapp tabs and try again.")), 8000);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, VERSION);
    } catch (e: any) {
      clearTimeout(timer);
      return fail(new Error("This browser blocked Recapp's storage: " + (e?.message || e)));
    }
    req.onblocked = () => console.warn("Recapp storage is waiting for another tab to close");
    req.onerror = () => {
      clearTimeout(timer);
      fail(new Error("Storage could not be opened: " + (req.error?.message || "unknown error")));
    };
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meetings")) db.createObjectStore("meetings", { keyPath: "id" });
      if (!db.objectStoreNames.contains("pcm")) {
        const s = db.createObjectStore("pcm", { keyPath: ["meetingId", "index"] });
        s.createIndex("meeting", "meetingId");
      }
      if (!db.objectStoreNames.contains("pieces")) {
        const s = db.createObjectStore("pieces", { keyPath: ["meetingId", "index"] });
        s.createIndex("meeting", "meetingId");
        s.createIndex("state", "state");
      }
      if (!db.objectStoreNames.contains("audio")) db.createObjectStore("audio", { keyPath: "key" });
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      db.onclose = () => (opening = null);
      if (settled) return db.close();
      settled = true;
      resolve(db);
    };
  });
  return opening;
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Storage write failed."));
    tx.onabort = () => reject(tx.error || new Error("Storage write was interrupted."));
  });

const result = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

async function put(store: string, value: unknown, key?: IDBValidKey) {
  const db = await open();
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).put(value, key);
  await done(tx);
}
async function get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
  const db = await open();
  return result(db.transaction(store).objectStore(store).get(key));
}
async function byMeeting<T>(store: string, meetingId: string): Promise<T[]> {
  const db = await open();
  return result(db.transaction(store).objectStore(store).index("meeting").getAll(meetingId));
}

export const db = {
  async meetings(): Promise<Meeting[]> {
    const d = await open();
    return result(d.transaction("meetings").objectStore("meetings").getAll());
  },
  meeting: (id: string) => get<Meeting>("meetings", id),
  saveMeeting: (m: Meeting) => put("meetings", m),
  /** Removes a meeting's audio parts so it can be transcribed again from the start. */
  async clearPieces(id: string) {
    const d = await open();
    const tx = d.transaction(["pcm", "pieces"], "readwrite");
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    tx.objectStore("pcm").delete(range);
    tx.objectStore("pieces").delete(range);
    await done(tx);
  },
  async deleteMeeting(id: string) {
    const d = await open();
    const tx = d.transaction(["meetings", "pcm", "pieces", "audio", "kv"], "readwrite");
    tx.objectStore("meetings").delete(id);
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    tx.objectStore("pcm").delete(range);
    tx.objectStore("pieces").delete(range);
    tx.objectStore("audio").delete(IDBKeyRange.bound(id + ":", id + ":￿"));
    for (const prefix of ["partial:", "importing:", "refs:"]) tx.objectStore("kv").delete(prefix + id);
    tx.objectStore("kv").delete(IDBKeyRange.bound(id + ":", id + ":￿"));
    await done(tx);
  },

  /** Saves a slice of PCM and its queue entry in one atomic write. */
  async savePiece(piece: Piece, pcm: Int16Array, clearCheckpoint = false) {
    const d = await open();
    const tx = d.transaction(clearCheckpoint ? ["pcm", "pieces", "kv"] : ["pcm", "pieces"], "readwrite");
    if (clearCheckpoint) tx.objectStore("kv").delete("partial:" + piece.meetingId);
    tx.objectStore("pcm").put({ meetingId: piece.meetingId, index: piece.index, data: pcm.buffer.slice(0) });
    tx.objectStore("pieces").put(piece);
    await done(tx);
  },
  async queuePieces(pieces: Piece[]) {
    const d = await open();
    const tx = d.transaction("pieces", "readwrite");
    for (const p of pieces) tx.objectStore("pieces").put(p);
    await done(tx);
  },
  async completePiece(piece: Piece, meeting: Meeting) {
    const d = await open();
    const tx = d.transaction(["meetings", "pieces"], "readwrite");
    tx.objectStore("meetings").put(meeting);
    tx.objectStore("pieces").put({...piece, state:"done", lastError:undefined});
    await done(tx);
  },
  updatePiece: (piece: Piece) => put("pieces", piece),
  pieces: (meetingId: string) => byMeeting<Piece>("pieces", meetingId),
  async pendingPieces(): Promise<Piece[]> {
    const d = await open();
    const all: Piece[] = await result(d.transaction("pieces").objectStore("pieces").index("state").getAll("pending"));
    return all.sort((a, b) => (a.meetingId === b.meetingId ? a.index - b.index : 0));
  },
  async pcm(meetingId: string, index: number): Promise<Int16Array | null> {
    const row = await get<{ data: ArrayBuffer }>("pcm", [meetingId, index]);
    return row ? new Int16Array(row.data) : null;
  },
  async keys(name: "pcm" | "audio" | "kv", range?: IDBKeyRange) {
    const d = await open();
    return result(d.transaction(name).objectStore(name).getAllKeys(range));
  },
  // Convert each block to a browser-managed Blob before reading the next one.
  async pcmBlob(id: string, signal?: AbortSignal) {
    const keys = await this.keys("pcm", IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    const parts: Blob[] = [];
    for (const key of keys) {
      if (signal?.aborted) return null;
      const row = await get<{data: ArrayBuffer}>("pcm", key);
      if (!row) throw new Error("A saved audio block is missing.");
      parts.push(new Blob([row.data]));
    }
    if (!parts.length) return null;
    const bytes = parts.reduce((sum, p) => sum + p.size, 0);
    return new Blob([wavHeader(bytes), ...parts], {type:"audio/wav"});
  },

  saveAudio: (key: string, data: ArrayBuffer | Blob, type: string) => put("audio", { key, data, type }),
  async audio(key: string): Promise<Blob | null> {
    const row = await get<{ data: ArrayBuffer | Blob; type: string }>("audio", key);
    return row ? new Blob([row.data], { type: row.type }) : null;
  },
  async appendAudio(key: string, chunk: ArrayBuffer, type: string) {
    // Small (5 s) MediaRecorder chunks are stored under key#n so writes stay cheap.
    const d = await open();
    const tx = d.transaction("kv", "readwrite");
    const store = tx.objectStore("kv");
    const count = ((await result(store.get(key + "#count"))) as number) || 0;
    store.put({ data: chunk, type }, key + "#" + count);
    store.put(count + 1, key + "#count");
    await done(tx);
  },
  async chunkedAudio(key: string): Promise<Blob | null> {
    const d = await open();
    const store = d.transaction("kv").objectStore("kv");
    const count = ((await result(store.get(key + "#count"))) as number) || 0;
    if (!count) return null;
    const parts: Blob[] = [];
    for (let i = 0; i < count; i++) {
      const p = await result(d.transaction("kv").objectStore("kv").get(key + "#" + i));
      if (p) parts.push(new Blob([p.data], {type:p.type}));
    }
    return new Blob(parts, { type: parts[0]?.type || "audio/mp4" });
  },

  kv: <T>(key: string) => get<T>("kv", key),
  setKv: (key: string, value: unknown) => put("kv", value, key),

  async estimate() {
    try {
      return await navigator.storage?.estimate?.();
    } catch {
      return undefined;
    }
  },
};

/** Ask the browser not to evict our data under storage pressure. */
export async function requestPersistence() {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted()))
      await navigator.storage.persist?.();
  } catch {
    /* not supported */
  }
}
