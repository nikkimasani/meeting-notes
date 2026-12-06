import { json } from './_lib/http.js';
import { respond, NOTES_MODEL } from './_lib/openai.js';
import { POST as notesPost } from './notes.js';
import { POST as chatPost } from './chat.js';
import { addPart, createJob, jobStatus, jobsConfigured, partPath, runJob, sealJob, signUpload, storagePut, storageRemove } from './_lib/recapp-jobs.js';
import { db } from './_lib/supabase.js';

// GET /api/health          -> configuration check
// GET /api/health?deep=1   -> speaks a short sentence with TTS, transcribes it
//                             with speaker labels, and summarizes it (≈ $0.002).
export async function GET(request) {
  const key = process.env.OPENAI_API_KEY;
  const out = { ok: !!key, configured: !!key, notesModel: NOTES_MODEL, notetaker: process.env.VEXA_API_KEY ? 'vexa' : process.env.RECALL_API_KEY ? 'recall' : 'not set up', checks: {} };
  if (!key || new URL(request.url).searchParams.get('deep') !== '1') return json(request, out, key ? 200 : 503);
  const step = async (name, fn) => {
    const t = Date.now();
    try { const value = await fn(); out.checks[name] = { ok: true, ms: Date.now() - t, value }; return value; }
    catch (e) { out.ok = false; out.checks[name] = { ok: false, ms: Date.now() - t, error: e.message }; return null; }
  };
  const audio = await step('tts', async () => {
    const r = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'alloy', response_format: 'wav', input: 'Hi team. Quick update: Sam will send the budget by Friday, and we agreed to launch the trailer on the third.' })
    });
    if (!r.ok) throw new Error(`TTS ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const buf = await r.arrayBuffer();
    return { bytes: buf.byteLength, buf };
  });
  if (process.env.VEXA_API_KEY) {
    await step('vexa', async () => {
      const r = await fetch((process.env.VEXA_API_BASE || 'https://api.cloud.vexa.ai') + '/bots/status', { headers: { 'X-API-Key': process.env.VEXA_API_KEY } });
      if (!r.ok) throw new Error(`Vexa ${r.status}: ${(await r.text()).slice(0, 160)}`);
      const d = await r.json();
      return { running: (d.running_bots || []).length };
    });
  }
  let transcript = '';
  if (audio) {
    for (const model of ['gpt-4o-transcribe-diarize', 'gpt-4o-transcribe']) {
      await step(model, async () => {
        const form = new FormData();
        form.append('file', new File([audio.buf], 'test.wav', { type: 'audio/wav' }));
        form.append('model', model);
        form.append('response_format', model.endsWith('diarize') ? 'diarized_json' : 'json');
        if (model.endsWith('diarize')) form.append('chunking_strategy', 'auto');
        const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
        const data = await r.json().catch(() => null);
        if (!r.ok) throw new Error(`${r.status}: ${data?.error?.message || 'failed'}`);
        transcript = transcript || data.text;
        return { text: data.text, segments: (data.segments || []).length };
      });
    }
    if (jobsConfigured()) {
      // Background transcription, end to end: upload a part, let the runner transcribe it, read it back.
      await step('backgroundJob', async () => {
        const id = `selftest-${Date.now().toString(36)}`;
        try {
          await signUpload(partPath(id, 0));
          await createJob(id, 'en');
          await storagePut(partPath(id, 0), new Uint8Array(audio.buf));
          await addPart(id, 0, 0, 12);
          await sealJob(id, 1);
          const outcome = await runJob(id, { budgetMs: 60000, idleMs: 5000 });
          const st = await jobStatus(id);
          if (st.done !== 1) throw new Error(`runner ${outcome}: ${JSON.stringify(st.failed)}`);
          return { outcome, segments: st.results[0].segments.length, speakers: [...new Set(st.results[0].segments.map(x => x.speaker))] };
        } finally {
          await storageRemove([partPath(id, 0), `recapp/${id}/ref-S1.wav`, `recapp/${id}/ref-S2.wav`]);
          await db(`recapp_jobs?id=eq.${id}`, { method: 'DELETE' }).catch(() => {});
        }
      });
    }
    delete audio.buf;
  }
  if (transcript) {
    await step('notes', async () => {
      const text = await respond(key, { model: NOTES_MODEL, input: `Summarize in one sentence: ${transcript}` });
      return text.slice(0, 200);
    });
  }
  if (transcript) {
    const lines = `[0:00] Speaker 1: ${transcript}\n[0:09] Speaker 2: Sounds good, I will book the launch room for Thursday.`;
    await step('notesEndpoint', async () => {
      const r = await notesPost(new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transcript: lines, speakers: ['Speaker 1', 'Speaker 2'] }) }));
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      return { title: data.title, outline: data.outline.length, actions: data.action_items.map(a => a.task) };
    });
    await step('chatEndpoint', async () => {
      const r = await chatPost(new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ context: lines, messages: [{ role: 'user', content: 'Who is sending the budget?' }] }) }));
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      return data.answer.slice(0, 160);
    });
  }
  return json(request, out, out.ok ? 200 : 502);
}
