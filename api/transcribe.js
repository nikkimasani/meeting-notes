import { corsHeaders } from './_lib/http.js';
import { ownerOnly } from './_lib/auth.js';
import { cleanRefs, transcribeWithModels } from './_lib/transcribe-core.js';

export const POST = ownerOnly(async (request) => {
  const requestId = request.headers.get('x-client-request-id') || crypto.randomUUID();
  const startedAt = Date.now();
  const respond = (body, status = 200) => json(request, { ...body, requestId }, status, requestId);
  const key = process.env.OPENAI_API_KEY;
  if (!key) return respond({ error: 'AI service is not configured.' }, 503);
  try {
    const incoming = await request.formData();
    const audio = incoming.get('audio');
    if (!(audio instanceof File) || !audio.size) return respond({ error: 'No audio was received.' }, 400);
    if (audio.size > 24 * 1024 * 1024) return respond({ error: 'Recording is larger than 24 MB. Import a shorter recording.' }, 413);
    const language = incoming.get('language');
    const prompt = String(incoming.get('prompt') || '').slice(0, 1000);
    const mode = String(incoming.get('mode') || 'diarize');
    let names = [], refs = [];
    try {
      names = JSON.parse(String(incoming.get('knownSpeakerNames') || '[]'));
      refs = JSON.parse(String(incoming.get('knownSpeakerReferences') || '[]'));
    } catch {}
    const known = cleanRefs(names, refs);
    console.info(JSON.stringify({ event: 'transcription_started', requestId, bytes: audio.size, type: audio.type }));
    let result;
    try {
      result = await transcribeWithModels(audio, { key, language, prompt, knownNames: known.names, knownRefs: known.refs, mode, requestId });
    } catch (error) {
      return respond({ error: error.message, model: 'none' }, error.status || 502);
    }
    const stamp = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
    const transcript = result.segments.length
      ? result.segments.map(segment => `[${stamp(segment.start)}] ${segment.speaker}: ${segment.text}`).join('\n\n')
      : result.text || '';
    console.info(JSON.stringify({ event: 'transcription_completed', requestId, elapsedMs: Date.now() - startedAt, transcriptChars: transcript.length }));
    return respond({ transcript, segments: result.segments, text: result.text, duration: result.duration });
  } catch (error) {
    console.error(JSON.stringify({ event: 'transcription_failed', requestId, elapsedMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) }));
    return respond({ error: error instanceof Error ? error.message : 'Transcription failed.' }, 500);
  }
});
export async function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}
function json(request, body, status = 200, requestId = '') {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(request), 'content-type': 'application/json', 'cache-control': 'no-store', 'x-transcription-request-id': requestId } });
}
