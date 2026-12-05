/**
 * Pulls the audio track out of an MP4 / MOV / M4A file (including long video
 * recordings from Teams, Zoom or an iPhone) without loading the file into
 * memory. Only the small index ("moov") is read whole; audio frames are read
 * in short batches with Blob.slice and decoded batch by batch.
 */

type Box = { type: string; start: number; end: number; body: number };

const ascii = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

async function bytesAt(blob: Blob, start: number, len: number) {
  return new Uint8Array(await blob.slice(start, Math.min(blob.size, start + len)).arrayBuffer());
}

/** Top-level boxes, found by reading only their headers. */
export async function topBoxes(blob: Blob): Promise<Box[]> {
  const out: Box[] = [];
  let pos = 0;
  while (pos + 8 <= blob.size && out.length < 10000) {
    const h = await bytesAt(blob, pos, 16);
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let size = dv.getUint32(0);
    let header = 8;
    if (size === 1 && h.length >= 16) {
      size = Number(dv.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = blob.size - pos;
    const type = ascii(h, 4);
    if (size < header || !/^[\x20-\x7e]{4}$/.test(type)) break;
    out.push({ type, start: pos, end: Math.min(blob.size, pos + size), body: pos + header });
    pos += size;
  }
  return out;
}

function kids(b: Uint8Array, from: number, to: number): Box[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Box[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    let size = dv.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) size = to - pos;
    if (size < header || pos + size > to) break;
    out.push({ type: ascii(b, pos + 4), start: pos, end: pos + size, body: pos + header });
    pos += size;
  }
  return out;
}
const find = (b: Uint8Array, box: Box, type: string) => kids(b, box.body, box.end).find((k) => k.type === type);
function path(b: Uint8Array, box: Box | undefined, ...types: string[]) {
  let cur = box;
  for (const t of types) cur = cur && find(b, cur, t);
  return cur;
}

/** Finds "esds" anywhere inside a sample entry (QuickTime nests it in "wave"). */
function findEsds(b: Uint8Array, from: number, to: number): number {
  for (let i = from; i + 8 <= to; i++) {
    if (b[i + 4] === 0x65 && b[i + 5] === 0x73 && b[i + 6] === 0x64 && b[i + 7] === 0x73) return i;
  }
  return -1;
}

function descLen(b: Uint8Array, p: { o: number }) {
  let len = 0;
  for (let i = 0; i < 4; i++) {
    const c = b[p.o++];
    len = (len << 7) | (c & 0x7f);
    if (!(c & 0x80)) break;
  }
  return len;
}

/** Object type and decoder config from an esds box. */
function parseEsds(b: Uint8Array, at: number) {
  const p = { o: at + 12 }; // size, type, version+flags
  if (b[p.o++] !== 0x03) return null;
  descLen(b, p);
  p.o += 2;
  const flags = b[p.o++];
  if (flags & 0x80) p.o += 2;
  if (flags & 0x40) p.o += b[p.o] + 1;
  if (flags & 0x20) p.o += 2;
  if (b[p.o++] !== 0x04) return null;
  descLen(b, p);
  const objectType = b[p.o];
  p.o += 13;
  let asc: Uint8Array | null = null;
  if (b[p.o] === 0x05) {
    p.o++;
    const n = descLen(b, p);
    asc = b.slice(p.o, p.o + n);
  }
  return { objectType, asc };
}

const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export type AudioTrack = {
  codec: "aac" | "mp3";
  sampleRate: number;
  channels: number;
  /** AAC: audio object type and frequency index for ADTS headers. */
  aot: number;
  freqIndex: number;
  asc: Uint8Array | null;
  offsets: Float64Array;
  sizes: Uint32Array;
  duration: number;
};

/** Reads the audio track index from an MP4/MOV. Returns null if this isn't one. */
export async function readAudioTrack(blob: Blob): Promise<AudioTrack | null> {
  const boxes = await topBoxes(blob);
  if (!boxes.some((x) => x.type === "ftyp" || x.type === "moov")) return null;
  const moovBox = boxes.find((x) => x.type === "moov");
  if (!moovBox) throw new Error("This recording is incomplete — it has no index. It may still be uploading or was cut off.");
  if (moovBox.end - moovBox.start > 300 * 1024 * 1024) throw new Error("This recording's index is too large to read.");
  const b = await bytesAt(blob, moovBox.start, moovBox.end - moovBox.start);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const moov: Box = { type: "moov", start: 0, end: b.length, body: moovBox.body - moovBox.start };

  for (const trak of kids(b, moov.body, moov.end).filter((k) => k.type === "trak")) {
    const mdia = find(b, trak, "mdia");
    const hdlr = mdia && find(b, mdia, "hdlr");
    if (!mdia || !hdlr || ascii(b, hdlr.body + 8) !== "soun") continue;
    const mdhd = find(b, mdia, "mdhd")!;
    const v = b[mdhd.body];
    const timescale = dv.getUint32(mdhd.body + (v === 1 ? 20 : 12));
    const durUnits = v === 1 ? Number(dv.getBigUint64(mdhd.body + 24)) : dv.getUint32(mdhd.body + 16);
    const stbl = path(b, mdia, "minf", "stbl");
    if (!stbl) continue;
    const stsd = find(b, stbl, "stsd")!;
    const entry = kids(b, stsd.body + 8, stsd.end)[0];
    if (!entry) continue;
    const qtVersion = dv.getUint16(entry.body + 8);
    const channels = dv.getUint16(entry.body + 16);
    const entryRate = dv.getUint32(entry.body + 24) >>> 16;
    const extra = qtVersion === 1 ? 16 : qtVersion === 2 ? 36 : 0;
    let codec: AudioTrack["codec"] | null = null;
    let asc: Uint8Array | null = null;
    if (entry.type === "mp4a") {
      const at = findEsds(b, entry.body + 28 + extra, entry.end);
      const es = at >= 0 ? parseEsds(b, at) : null;
      if (es?.objectType === 0x40 || es?.objectType === 0x66 || es?.objectType === 0x67) codec = "aac";
      else if (es?.objectType === 0x69 || es?.objectType === 0x6b) codec = "mp3";
      else if (!es) codec = "aac";
      asc = es?.asc || null;
    } else if (entry.type === ".mp3") codec = "mp3";
    if (!codec) throw new Error(`This file's audio format (${entry.type}) isn't supported. Export it as MP4/M4A with AAC audio, or as MP3.`);

    let aot = 2,
      freqIndex = FREQS.indexOf(entryRate),
      sampleRate = entryRate,
      chans = channels || 1;
    if (asc && asc.length >= 2) {
      aot = asc[0] >> 3;
      freqIndex = ((asc[0] & 7) << 1) | (asc[1] >> 7);
      const cfg = (asc[1] >> 3) & 15;
      if (cfg) chans = cfg;
      if (FREQS[freqIndex]) sampleRate = FREQS[freqIndex];
    }
    if (aot === 5 || aot === 29) aot = 2; // HE-AAC: core is AAC-LC, SBR is implicit
    if (freqIndex < 0) freqIndex = 3;

    // Sample table
    const stsz = find(b, stbl, "stsz")!;
    const fixed = dv.getUint32(stsz.body + 4);
    const count = dv.getUint32(stsz.body + 8);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || dv.getUint32(stsz.body + 12 + i * 4);
    const stco = find(b, stbl, "stco");
    const co64 = find(b, stbl, "co64");
    const chunkCount = dv.getUint32((stco || co64)!.body + 4);
    const chunkOff = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++)
      chunkOff[i] = stco ? dv.getUint32(stco.body + 8 + i * 4) : Number(dv.getBigUint64(co64!.body + 8 + i * 8));
    const stsc = find(b, stbl, "stsc")!;
    const runs = dv.getUint32(stsc.body + 4);
    const offsets = new Float64Array(count);
    let s = 0;
    for (let r = 0; r < runs && s < count; r++) {
      const first = dv.getUint32(stsc.body + 8 + r * 12) - 1;
      const per = dv.getUint32(stsc.body + 12 + r * 12);
      const last = r + 1 < runs ? dv.getUint32(stsc.body + 8 + (r + 1) * 12) - 1 : chunkCount;
      for (let c = first; c < last && s < count; c++) {
        let o = chunkOff[c];
        for (let k = 0; k < per && s < count; k++) {
          offsets[s] = o;
          o += sizes[s];
          s++;
        }
      }
    }
    if (!count) throw new Error("This recording has no audio in it.");
    return { codec, sampleRate, channels: chans, aot, freqIndex, asc, offsets, sizes, duration: timescale ? durUnits / timescale : 0 };
  }
  throw new Error("This video has no audio track.");
}

/** Reads samples [from, to) and returns them as separate frames. */
async function readSamples(blob: Blob, t: AudioTrack, from: number, to: number): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  let i = from;
  while (i < to) {
    // Read runs of samples that sit close together in one slice.
    const start = t.offsets[i];
    let j = i;
    let end = start + t.sizes[i];
    while (j + 1 < to && t.offsets[j + 1] >= start && t.offsets[j + 1] + t.sizes[j + 1] - start < 24 * 1024 * 1024) {
      j++;
      end = Math.max(end, t.offsets[j] + t.sizes[j]);
    }
    const buf = await bytesAt(blob, start, end - start);
    for (let k = i; k <= j; k++) {
      const o = t.offsets[k] - start;
      out.push(buf.subarray(o, o + t.sizes[k]));
    }
    i = j + 1;
  }
  return out;
}

function adts(t: AudioTrack, frames: Uint8Array[]) {
  const total = frames.reduce((n, f) => n + f.length + 7, 0);
  const out = new Uint8Array(total);
  let o = 0;
  const profile = Math.max(0, Math.min(3, t.aot - 1));
  const chan = Math.min(7, t.channels);
  for (const f of frames) {
    const len = f.length + 7;
    out[o] = 0xff;
    out[o + 1] = 0xf1;
    out[o + 2] = (profile << 6) | (t.freqIndex << 2) | (chan >> 2);
    out[o + 3] = ((chan & 3) << 6) | (len >> 11);
    out[o + 4] = (len >> 3) & 0xff;
    out[o + 5] = ((len & 7) << 5) | 0x1f;
    out[o + 6] = 0xfc;
    out.set(f, o + 7);
    o += len;
  }
  return out;
}

const concat = (frames: Uint8Array[]) => {
  const out = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let o = 0;
  for (const f of frames) {
    out.set(f, o);
    o += f.length;
  }
  return out;
};

/** Streaming down-mix + resample to a target rate, carrying state across batches. */
class Resampler {
  private pos = 0; // fractional read position into the stream, in input samples
  private acc = 0;
  private n = 0;
  constructor(
    private inRate: number,
    private outRate: number,
  ) {}
  push(mono: Float32Array): Int16Array {
    const ratio = this.inRate / this.outRate;
    const out: number[] = [];
    for (let i = 0; i < mono.length; i++) {
      this.acc += mono[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= ratio) {
        this.pos -= ratio;
        const s = Math.max(-1, Math.min(1, this.acc / this.n));
        out.push(s < 0 ? s * 32768 : s * 32767);
        this.acc = 0;
        this.n = 0;
      }
    }
    return Int16Array.from(out);
  }
}

function audioDataToMono(ad: AudioData): Float32Array {
  const frames = ad.numberOfFrames;
  const chans = ad.numberOfChannels;
  const mono = new Float32Array(frames);
  const fmt = ad.format || "f32-planar";
  const planar = fmt.endsWith("-planar");
  const isInt = fmt.startsWith("s16");
  const scale = isInt ? 1 / 32768 : 1;
  if (planar) {
    for (let c = 0; c < chans; c++) {
      const size = ad.allocationSize({ planeIndex: c });
      const buf = new ArrayBuffer(size);
      ad.copyTo(buf, { planeIndex: c });
      const arr = isInt ? new Int16Array(buf) : new Float32Array(buf);
      for (let i = 0; i < frames; i++) mono[i] += (arr[i] * scale) / chans;
    }
  } else {
    const buf = new ArrayBuffer(ad.allocationSize({ planeIndex: 0 }));
    ad.copyTo(buf, { planeIndex: 0 });
    const arr = isInt ? new Int16Array(buf) : new Float32Array(buf);
    for (let i = 0; i < frames; i++) {
      let s = 0;
      for (let c = 0; c < chans; c++) s += arr[i * chans + c];
      mono[i] = (s * scale) / chans;
    }
  }
  return mono;
}

/**
 * Decodes the audio track of an MP4/MOV batch by batch.
 * Tries the browser's audio decoder on ADTS/MP3 frames first, then WebCodecs.
 */
export async function decodeMp4Audio(
  blob: Blob,
  t: AudioTrack,
  rate: number,
  decodeAudio: (data: ArrayBuffer) => Promise<AudioBuffer>,
  onChunk: (pcm: Int16Array) => Promise<void> | void,
  onProgress?: (fraction: number) => void,
) {
  const perBatch = Math.max(1, Math.round((20 * t.sampleRate) / (t.codec === "aac" ? 1024 : 1152)));
  const total = t.sizes.length;
  type Mode = "native" | "webcodecs";
  let mode: Mode | null = null;
  let lastError: unknown = null;

  const toPcm = (ab: AudioBuffer) => {
    const chans = Array.from({ length: ab.numberOfChannels }, (_, c) => ab.getChannelData(c));
    const mono = new Float32Array(ab.length);
    for (const ch of chans) for (let i = 0; i < ab.length; i++) mono[i] += ch[i] / chans.length;
    return mono;
  };
  let nativeResampler: Resampler | null = null;

  const native = async (frames: Uint8Array[]) => {
    const data = t.codec === "aac" ? adts(t, frames) : concat(frames);
    const ab = await decodeAudio(data.buffer as ArrayBuffer);
    nativeResampler ||= new Resampler(ab.sampleRate, rate);
    return nativeResampler.push(toPcm(ab));
  };

  let decoder: AudioDecoder | null = null;
  let pending: Float32Array[] = [];
  let wcError: unknown = null;
  let wcResampler: Resampler | null = null;
  let ts = 0;
  const webcodecs = async (frames: Uint8Array[]) => {
    if (typeof AudioDecoder === "undefined") throw new Error("WebCodecs unavailable");
    if (!decoder) {
      const config: AudioDecoderConfig = {
        codec: t.codec === "aac" ? `mp4a.40.${t.aot}` : "mp3",
        sampleRate: t.sampleRate,
        numberOfChannels: t.channels,
        ...(t.asc ? { description: t.asc } : {}),
      };
      const ok = await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
      if (!ok.supported) throw new Error("This device can't decode this audio.");
      decoder = new AudioDecoder({
        output: (ad) => {
          wcResampler ||= new Resampler(ad.sampleRate, rate);
          pending.push(audioDataToMono(ad));
          ad.close();
        },
        error: (e) => (wcError = e),
      });
      decoder.configure(config);
    }
    const step = ((t.codec === "aac" ? 1024 : 1152) / t.sampleRate) * 1e6;
    for (const f of frames) {
      decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: Math.round(ts), data: f }));
      ts += step;
    }
    await decoder.flush();
    if (wcError) throw wcError;
    const all = pending;
    pending = [];
    const len = all.reduce((n, a) => n + a.length, 0);
    const mono = new Float32Array(len);
    let o = 0;
    for (const a of all) {
      mono.set(a, o);
      o += a.length;
    }
    return wcResampler ? wcResampler.push(mono) : new Int16Array(0);
  };

  let produced = 0;
  try {
    for (let i = 0; i < total; i += perBatch) {
      const frames = await readSamples(blob, t, i, Math.min(total, i + perBatch));
      let pcm: Int16Array | null = null;
      const forced = (globalThis as { __recappDecoder?: Mode }).__recappDecoder; // test hook
      const order: Mode[] = mode ? [mode] : forced ? [forced] : ["native", "webcodecs"];
      for (const m of order) {
        try {
          pcm = m === "native" ? await native(frames) : await webcodecs(frames);
          mode = m;
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (!pcm) {
        // A damaged batch in the middle: keep going, but give up if nothing works at all.
        if (!mode) throw lastError || new Error("This device couldn't decode the audio.");
        continue;
      }
      if (pcm.length) {
        produced += pcm.length;
        await onChunk(pcm);
      }
      onProgress?.(Math.min(1, (i + perBatch) / total));
    }
  } finally {
    if (decoder) (decoder as AudioDecoder).close();
  }
  if (!produced) throw lastError || new Error("No audio could be read from this file.");
}
