// One place that talks to the OpenAI transcription API, used by /api/transcribe
// (parts sent by the app) and by the background job runner.

const DIARIZE = { name: 'gpt-4o-transcribe-diarize', format: 'diarized_json', chunking: true, knownNames: [], knownRefs: [] };
const PLAIN = { name: 'gpt-4o-transcribe', format: 'json', chunking: false };

export function cleanRefs(names, refs) {
  if (!Array.isArray(names) || !Array.isArray(refs) || names.length !== refs.length) return { names: [], refs: [] };
  const n = names.slice(0, 4).map(String);
  const r = refs.slice(0, 4).map(String).filter(ref => ref.startsWith('data:audio/'));
  return r.length === n.length ? { names: n, refs: r } : { names: [], refs: [] };
}

/** Tries speaker-labelled transcription (with voice samples), then without, then plain. */
export async function transcribeWithModels(audio, { key, language, prompt = '', knownNames = [], knownRefs = [], mode = 'diarize', requestId = '' }) {
  const models = mode === 'fast'
    ? [PLAIN]
    : knownNames.length
      ? [{ ...DIARIZE, knownNames, knownRefs }, DIARIZE, PLAIN]
      : [DIARIZE, PLAIN];
  let lastError = '';
  let result;
  for (const model of models) {
    result = await attempt(audio, language, prompt, key, model, requestId);
    if (result.ok) break;
    lastError = result.data?.error?.message || lastError;
    if (result.status === 401 || result.status === 403) throw Object.assign(new Error(lastError || 'The AI key was rejected.'), { status: result.status });
  }
  if (!result?.ok) throw Object.assign(new Error(lastError || 'The transcription service is temporarily unavailable. Your recording is safe; please try again shortly.'), { status: result?.status && result.status !== 200 ? result.status : 502 });
  const data = result.data;
  const segments = Array.isArray(data.segments) ? data.segments.filter(s => s && s.text).map(s => ({
    speaker: String(s.speaker || 'Speaker'), text: String(s.text).trim(), start: Number(s.start) || 0, end: Number(s.end) || 0
  })) : [];
  return { segments, text: data.text || '', duration: Number(data.duration) || 0 };
}

async function attempt(audio, language, prompt, key, model, requestId) {
  const form = new FormData();
  form.append('file', audio, audio.name || 'meeting.wav');
  form.append('model', model.name);
  form.append('response_format', model.format);
  if (model.chunking) form.append('chunking_strategy', 'auto');
  if (language && language !== 'auto') form.append('language', language);
  if (prompt && !model.chunking) form.append('prompt', prompt);
  (model.knownNames || []).forEach((name, i) => {
    form.append('known_speaker_names[]', name);
    form.append('known_speaker_references[]', model.knownRefs[i]);
  });
  try {
    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(120000)
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!response.ok || data === null) console.warn(JSON.stringify({
      event: 'transcription_attempt_failed', requestId, model: model.name, status: response.status,
      upstreamRequestId: response.headers.get('x-request-id') || ''
    }));
    return { ok: response.ok && data !== null, status: response.status, data };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'transcription_attempt_failed', requestId, model: model.name, status: 0, error: error instanceof Error ? error.name : String(error) }));
    return { ok: false, status: 502, data: null };
  }
}
