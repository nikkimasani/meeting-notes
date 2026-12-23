import { db } from "./db";
import { newMeeting, store } from "./store";
import { migrateOldData } from "./migrate";

// Scan keys first. Never load all audio into memory or replace an existing transcript.
export async function findRecordings() {
  const files = new Map<string, Set<string>>();
  const pcm = new Map<string, number[]>();
  function addFile(key: string) {
    const id = key.split(":")[0];
    if (!id || !key.includes(":")) return;
    if (!files.has(id)) files.set(id, new Set());
    files.get(id)!.add(key);
  }
  for (const key of await db.keys("audio")) addFile(String(key));
  for (const key of await db.keys("kv")) {
    if (typeof key === "string" && /:rec\d+#count$/.test(key)) addFile(key.slice(0, -6));
  }
  for (const key of await db.keys("pcm")) {
    if (!Array.isArray(key)) continue;
    const [id, index] = key as [string, number];
    if (!pcm.has(id)) pcm.set(id, []);
    pcm.get(id)!.push(index);
  }
  let count = 0;
  for (const id of new Set([...files.keys(), ...pcm.keys()])) {
    const current = store.get(id);
    if (current?.status === "recording" || current?.status === "processing") continue;
    const audioFiles = [...(current?.audioFiles || [])];
    for (const key of [...(files.get(id) || [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      if (audioFiles.some((f) => f.key === key)) continue;
      const type = (await db.kv<{ type: string }>(key + "#0"))?.type || (await db.audio(key))?.type || "audio/mp4";
      const ext = type.includes("webm") ? "webm" : type.includes("wav") ? "wav" : type.includes("mpeg") ? "mp3" : "m4a";
      audioFiles.push({ key, type, name: "recovered-" + (audioFiles.length + 1) + "." + ext });
    }
    const hasPcm = pcm.has(id);
    if (current) {
      if (current.audioFiles.length === audioFiles.length && current.hasPcm === hasPcm) continue;
      store.update(id, { audioFiles, hasPcm });
    } else {
      if (await db.meeting(id)) continue;
      const pieces = await db.pieces(id);
      let duration = pieces.reduce((n, p) => Math.max(n, p.start + p.duration), 0);
      if (!duration)
        for (const index of pcm.get(id) || []) duration += ((await db.pcm(id, index))?.length || 0) / 16000;
      await store.add(
        newMeeting({
          id,
          title: "Recovered audio · " + id.slice(-6),
          duration,
          hasPcm,
          audioFiles,
          status: hasPcm ? "ready" : "needs_audio_processing",
          source: "migrated",
        }),
      );
    }
    count++;
  }
  return count + (await migrateOldData(true));
}
