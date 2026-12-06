// Server-side transcription for Recapp imports.
//
// The phone uploads 30-second WAV parts straight to Supabase Storage, then the
// server transcribes them one after another in the background — so the phone
// can be locked once the upload is done. Parts are processed in order so each
// speaker keeps the same label across the whole meeting (short voice samples of
// each speaker are passed to the next part, as the app itself does).

import { db } from './supabase.js';
import { transcribeWithModels } from './transcribe-core.js';

const BUCKET = 'meeting-transcription-chunks';
const MAX_ATTEMPTS = 4;
const LEASE_MS = 3 * 60 * 1000;

function storageBase() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Background transcription is not configured.');
  return { url, key, headers: { apikey: key, authorization: `Bearer ${key}` } };
}
const safe = (path) => path.split('/').map(encodeURIComponent).join('/');

export function jobsConfigured() {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_ANON_KEY && process.env.OPENAI_API_KEY);
}

export const partPath = (jobId, idx) => `recapp/${jobId}/${String(idx).padStart(5, '0')}.wav`;

/** A one-time URL the phone can PUT one audio part to. */
export async function signUpload(path) {
  const { url, headers } = storageBase();
  const res = await fetch(`${url}/storage/v1/object/upload/sign/${BUCKET}/${safe(path)}`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-upsert': 'true' }, body: '{}',
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) throw new Error(data.message || data.error || `Could not prepare the upload (${res.status}).`);
  return `${url}/storage/v1${data.url}`;
}

export async function storagePut(path, bytes, type = 'audio/wav') {
  const { url, headers } = storageBase();
  const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${safe(path)}`, {
    method: 'POST', headers: { ...headers, 'content-type': type, 'x-upsert': 'true' }, body: bytes, signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`Storage upload failed (${res.status}).`);
}

export async function storageGet(path) {
  const { url, headers } = storageBase();
  const res = await fetch(`${url}/storage/v1/object/authenticated/${BUCKET}/${safe(path)}`, { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw Object.assign(new Error(`Audio part could not be downloaded (${res.status}).`), { status: res.status });
  return new Uint8Array(await res.arrayBuffer());
}

export async function storageRemove(paths) {
  if (!paths.length) return;
  const { url, headers } = storageBase();
  await fetch(`${url}/storage/v1/object/${BUCKET}`, {
    method: 'DELETE', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: paths }),
    signal: AbortSignal.timeout(20000)
  }).catch(() => {});
}

// ---------- WAV helpers ----------
function wavInfo(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rate = 16000, channels = 1, bits = 16, dataAt = 44, dataLen = bytes.length - 44;
  let p = 12;
  while (p + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
    const size = dv.getUint32(p + 4, true);
    if (id === 'fmt ') { channels = dv.getUint16(p + 10, true); rate = dv.getUint32(p + 12, true); bits = dv.getUint16(p + 22, true); }
    if (id === 'data') { dataAt = p + 8; dataLen = Math.min(size, bytes.length - dataAt); break; }
    p += 8 + size + (size & 1);
  }
  return { rate, channels, bits, dataAt, dataLen };
}

/** A new WAV file holding seconds [from, to) of the given WAV. */
export function sliceWav(bytes, from, to) {
  const { rate, channels, bits, dataAt, dataLen } = wavInfo(bytes);
  const frame = channels * (bits / 8);
  const a = Math.max(0, Math.floor(from * rate)) * frame;
  const b = Math.min(dataLen, Math.floor(to * rate) * frame);
  const body = bytes.subarray(dataAt + a, dataAt + Math.max(a, b));
  const out = new Uint8Array(44 + body.length);
  const dv = new DataView(out.buffer);
  const w = (o, s) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + body.length, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, channels, true); dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * frame, true); dv.setUint16(32, frame, true); dv.setUint16(34, bits, true);
  w(36, 'data'); dv.setUint32(40, body.length, true); out.set(body, 44);
  return out;
}

const toDataUrl = (bytes) => `data:audio/wav;base64,${Buffer.from(bytes).toString('base64')}`;
const round = (n) => Math.round(n * 100) / 100;

/** Maps the service's speaker labels onto stable ids (S1, S2…) for the whole meeting. */
export function mapSpeakers(raw, knownIds, speakerCount, lastSpeaker, duration) {
  const known = new Set(knownIds);
  const labelMap = new Map();
  let count = speakerCount;
  let last = lastSpeaker;
  const segments = [];
  const list = raw.length ? raw : [];
  for (const s of list) {
    const text = String(s.text || '').trim();
    if (!text) continue;
    let id;
    if (known.has(s.speaker)) id = s.speaker;
    else if (s.speaker === '?') id = last || 'S1';
    else {
      if (!labelMap.has(s.speaker)) labelMap.set(s.speaker, count < 8 ? `S${++count}` : last || 'S1');
      id = labelMap.get(s.speaker);
    }
    const start = Number(s.start) || 0;
    segments.push({ speaker: id, text, start, end: Number(s.end) || start || duration || 0 });
    last = id;
  }
  return { segments, labelMap, count, last };
}

// ---------- jobs ----------
export async function createJob(id, language) {
  await db('recapp_jobs', { method: 'POST', headers: { prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ id, language: language || 'auto' }) });
}

export async function addPart(jobId, idx, start, duration) {
  await db('recapp_parts', {
    method: 'POST', headers: { prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ job_id: jobId, idx, start_sec: start, duration, path: partPath(jobId, idx), state: 'uploaded', attempts: 0, last_error: null, result: null })
  });
}

export async function sealJob(jobId, total) {
  await db(`recapp_jobs?id=eq.${encodeURIComponent(jobId)}`, { method: 'PATCH', body: JSON.stringify({ sealed: true, total }) });
}

export async function jobStatus(jobId, after = -1) {
  const [job] = (await db(`recapp_jobs?id=eq.${encodeURIComponent(jobId)}&select=id,sealed,total,lease_until,last_progress_at`)) || [];
  if (!job) return null;
  const parts = (await db(`recapp_parts?job_id=eq.${encodeURIComponent(jobId)}&select=idx,state,attempts,last_error,result&order=idx`)) || [];
  return {
    id: job.id, sealed: job.sealed, total: job.total,
    running: !!job.lease_until && new Date(job.lease_until).getTime() > Date.now(),
    lastProgressAt: job.last_progress_at,
    uploaded: parts.length,
    waiting: parts.filter(p => p.state === 'uploaded').length,
    done: parts.filter(p => p.state === 'done').length,
    failed: parts.filter(p => p.state === 'failed').map(p => ({ idx: p.idx, error: p.last_error })),
    results: parts.filter(p => p.state === 'done' && p.idx > after).map(p => ({ idx: p.idx, segments: p.result?.segments || [] }))
  };
}

async function claim(jobId) {
  const now = new Date();
  const rows = await db(
    `recapp_jobs?id=eq.${encodeURIComponent(jobId)}&or=(lease_until.is.null,lease_until.lt.${encodeURIComponent(now.toISOString())})`,
    { method: 'PATCH', headers: { prefer: 'return=representation' }, body: JSON.stringify({ lease_until: new Date(now.getTime() + LEASE_MS).toISOString() }) }
  );
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function patchJob(jobId, fields) {
  await db(`recapp_jobs?id=eq.${encodeURIComponent(jobId)}`, { method: 'PATCH', body: JSON.stringify(fields) });
}

/**
 * Transcribes this job's waiting parts in order until they're done or the time
 * budget runs out. Returns 'done' | 'idle' | 'budget' | 'busy'.
 */
export async function runJob(jobId, { budgetMs = 240000, idleMs = 75000, requestId = crypto.randomUUID() } = {}) {
  const started = Date.now();
  const job = await claim(jobId);
  if (!job) return 'busy';
  const key = process.env.OPENAI_API_KEY;
  let refs = Array.isArray(job.refs) ? job.refs : [];
  let count = job.speaker_count || 0;
  const refCache = new Map();
  let idleSince = Date.now();
  let outcome = 'budget';
  try {
    while (Date.now() - started < budgetMs) {
      const [part] = (await db(`recapp_parts?job_id=eq.${encodeURIComponent(jobId)}&state=eq.uploaded&order=idx&limit=1`)) || [];
      if (!part) {
        const [fresh] = (await db(`recapp_jobs?id=eq.${encodeURIComponent(jobId)}&select=sealed`)) || [];
        if (fresh?.sealed) { outcome = 'done'; break; }
        if (Date.now() - idleSince > idleMs) { outcome = 'idle'; break; }
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      idleSince = Date.now();
      // The part before this one, for "same speaker continues" fallback.
      const [prev] = (await db(`recapp_parts?job_id=eq.${encodeURIComponent(jobId)}&idx=lt.${part.idx}&state=eq.done&order=idx.desc&limit=1&select=result`)) || [];
      const lastSpeaker = prev?.result?.segments?.at(-1)?.speaker || null;
      try {
        const audio = await storageGet(part.path);
        const usable = refs.slice(0, 4);
        const refUrls = [];
        for (const r of usable) {
          if (!refCache.has(r.path)) refCache.set(r.path, toDataUrl(await storageGet(r.path)));
          refUrls.push(refCache.get(r.path));
        }
        const data = await transcribeWithModels(new File([audio], `part-${part.idx}.wav`, { type: 'audio/wav' }), {
          key, language: job.language, knownNames: usable.map(r => r.id), knownRefs: refUrls, requestId
        });
        const raw = data.segments.length ? data.segments : String(data.text || '').trim() ? [{ speaker: '?', text: String(data.text).trim(), start: 0, end: part.duration }] : [];
        const mapped = mapSpeakers(raw, usable.map(r => r.id), count, lastSpeaker, part.duration);
        count = mapped.count;
        // Voice samples of new speakers, so later parts keep their labels.
        if (refs.length < 4 && mapped.labelMap.size) {
          for (const [label, id] of mapped.labelMap) {
            if (refs.length >= 4 || refs.some(r => r.id === id)) continue;
            const theirs = raw.filter(s => s.speaker === label).map(s => ({ start: Number(s.start) || 0, end: Number(s.end) || 0 }))
              .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
            if (!theirs || theirs.end - theirs.start < 2) continue;
            const clip = sliceWav(audio, theirs.start, theirs.start + Math.min(8, theirs.end - theirs.start));
            const path = `recapp/${jobId}/ref-${id}.wav`;
            await storagePut(path, clip);
            refs = [...refs, { id, path }];
          }
        }
        const segments = mapped.segments.map(s => ({ speaker: s.speaker, text: s.text, start: round(part.start_sec + s.start), end: round(part.start_sec + s.end) }));
        await db(`recapp_parts?job_id=eq.${encodeURIComponent(jobId)}&idx=eq.${part.idx}`, {
          method: 'PATCH', body: JSON.stringify({ state: 'done', result: { segments }, attempts: part.attempts + 1, last_error: null, updated_at: new Date().toISOString() })
        });
        await patchJob(jobId, { refs, speaker_count: count, last_progress_at: new Date().toISOString(), lease_until: new Date(Date.now() + LEASE_MS).toISOString() });
        void storageRemove([part.path]);
      } catch (error) {
        const attempts = part.attempts + 1;
        const permanent = error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404 || error.status === 413;
        const failed = permanent || attempts >= MAX_ATTEMPTS;
        console.warn(JSON.stringify({ event: 'recapp_part_failed', requestId, jobId, idx: part.idx, attempts, error: error.message }));
        await db(`recapp_parts?job_id=eq.${encodeURIComponent(jobId)}&idx=eq.${part.idx}`, {
          method: 'PATCH', body: JSON.stringify({ state: failed ? 'failed' : 'uploaded', attempts, last_error: String(error.message || error).slice(0, 300), updated_at: new Date().toISOString() })
        });
        if (error.status === 401 || error.status === 403) { outcome = 'done'; break; }
        if (!failed) await new Promise(r => setTimeout(r, Math.min(20000, attempts * 4000)));
      }
    }
  } finally {
    await patchJob(jobId, { lease_until: null }).catch(() => {});
  }
  return outcome;
}

/** Jobs with parts waiting and nobody working on them (for the per-minute check). */
export async function stalledJobs() {
  const rows = (await db(`recapp_parts?state=eq.uploaded&select=job_id&limit=200`)) || [];
  const ids = [...new Set(rows.map(r => r.job_id))];
  if (!ids.length) return [];
  const jobs = (await db(`recapp_jobs?id=in.(${ids.map(encodeURIComponent).join(',')})&select=id,lease_until`)) || [];
  return jobs.filter(j => !j.lease_until || new Date(j.lease_until).getTime() < Date.now()).map(j => j.id);
}

/** Removes jobs older than three days, with any audio left behind. */
export async function cleanupOldJobs() {
  const cutoff = new Date(Date.now() - 3 * 864e5).toISOString();
  const old = (await db(`recapp_jobs?created_at=lt.${encodeURIComponent(cutoff)}&select=id&limit=50`)) || [];
  for (const { id } of old) {
    const parts = (await db(`recapp_parts?job_id=eq.${encodeURIComponent(id)}&select=path`)) || [];
    await storageRemove([...parts.map(p => p.path), ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => `recapp/${id}/ref-S${n}.wav`)]);
    await db(`recapp_jobs?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  return old.length;
}
