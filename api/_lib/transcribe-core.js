// Shared by synchronous transcription and both background job runners.
import { DEEPGRAM_MODEL, transcribeWithDeepgram } from './deepgram.js';

const LEGACY_MODEL = 'gpt-4o-transcribe-diarize';
const LEGACY_SHUTDOWN = Date.parse('2027-02-26T00:00:00Z');
export const PLAIN_MODEL = 'gpt-transcribe';

export function speakerModel() {
  if (process.env.DEEPGRAM_API_KEY) return DEEPGRAM_MODEL;
  return Date.now() < LEGACY_SHUTDOWN ? LEGACY_MODEL : null;
}

export function cleanRefs(names, refs) {
  if (!Array.isArray(names) || !Array.isArray(refs) || names.length !== refs.length) return { names: [], refs: [] };
  const n = names.slice(0, 4).map(String);
  const r = refs.slice(0, 4).map(String).filter(ref => ref.startsWith('data:audio/'));
  return r.length === n.length ? { names: n, refs: r } : { names: [], refs: [] };
}

export async function transcribeWithModels(audio, {
  key, language, prompt = '', knownNames = [], knownRefs = [], mode = 'diarize', requestId = '', timeoutMs = 120000
}) {
  const diarizer = mode === 'fast' ? null : speakerModel();
  if (diarizer === DEEPGRAM_MODEL) {
    try {
      return await transcribeWithDeepgram(audio, {
        key: process.env.DEEPGRAM_API_KEY, language, knownNames, knownRefs, timeoutMs: Math.min(timeoutMs, 45000)
      });
    } catch (error) {
      logFailure(requestId, diarizer, error.status || 0);
    }
  }

  const legacy = diarizer === LEGACY_MODEL;
  const attempts = legacy && knownNames.length ? [LEGACY_MODEL, LEGACY_MODEL, PLAIN_MODEL]
    : legacy ? [LEGACY_MODEL, PLAIN_MODEL] : [PLAIN_MODEL];
  let lastError;
  for (const [index, model] of attempts.entries()) {
    const withReferences = model === LEGACY_MODEL && index === 0;
    try {
      return await transcribeWithOpenAI(audio, {
        key, language, prompt, model, requestId, timeoutMs,
        knownNames: withReferences ? knownNames : [], knownRefs: withReferences ? knownRefs : []
      });
    } catch (error) {
      lastError = error;
      if (error.status === 401 || error.status === 403) throw error;
    }
  }
  throw lastError;
}

async function transcribeWithOpenAI(audio, { key, language, prompt, model, requestId, timeoutMs, knownNames, knownRefs }) {
  const diarize = model === LEGACY_MODEL;
  const form = new FormData();
  form.append('file', audio, audio.name || 'meeting.wav');
  form.append('model', model);
  form.append('response_format', diarize ? 'diarized_json' : 'json');
  if (diarize) form.append('chunking_strategy', 'auto');
  if (language && language !== 'auto') form.append(diarize ? 'language' : 'languages[]', language);
  if (prompt && !diarize) form.append('prompt', prompt);
  knownNames.forEach((name, index) => {
    form.append('known_speaker_names[]', name);
    form.append('known_speaker_references[]', knownRefs[index]);
  });
  let response;
  try {
    response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    logFailure(requestId, model, 0);
    throw transcriptionError(502);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.text !== 'string') {
    logFailure(requestId, model, response.status, response.headers.get('x-request-id') || '');
    throw transcriptionError(response.ok ? 502 : response.status, data?.error?.message);
  }
  const segments = Array.isArray(data.segments) ? data.segments.filter(s => s?.text).map(s => ({
    speaker: String(s.speaker || 'Speaker'), text: String(s.text).trim(), start: Number(s.start) || 0, end: Number(s.end) || 0
  })) : [];
  return { model, segments, text: data.text, duration: Number(data.duration ?? data.usage?.seconds) || 0 };
}

function transcriptionError(status, message) {
  const retryable = [408, 409, 429].includes(status) || status >= 500;
  return Object.assign(new Error(message || 'The transcription service is temporarily unavailable. Your recording is safe. Please try again shortly.'), { status, retryable });
}

function logFailure(requestId, model, status, upstreamRequestId = '') {
  console.warn(JSON.stringify({ event: 'transcription_attempt_failed', requestId, model, status, upstreamRequestId }));
}
