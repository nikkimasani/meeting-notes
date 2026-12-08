import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://supa.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.OPENAI_API_KEY = 'sk-test';

// ---- in-memory Supabase (just the queries the runner uses) + fake OpenAI ----
const tables = { recapp_jobs: [], recapp_parts: [] };
const files = new Map();
const openaiCalls = [];
let failNext = 0;

function wav(seconds) {
  const n = Math.round(seconds * 16000) * 2;
  const b = new Uint8Array(44 + n);
  const dv = new DataView(b.buffer);
  const w = (o, s) => { for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n, true);
  return b;
}

function matches(row, params) {
  for (const [k, v] of params) {
    if (['select', 'order', 'limit'].includes(k)) continue;
    if (k === 'or') {
      const now = decodeURIComponent(v).match(/lease_until\.lt\.([^)]+)/)[1];
      if (!(row.lease_until == null || new Date(row.lease_until) < new Date(now))) return false;
      continue;
    }
    const [op, ...rest] = v.split('.');
    const val = decodeURIComponent(rest.join('.'));
    const cell = row[k];
    if (op === 'eq' && String(cell) !== val) return false;
    if (op === 'lt' && !(Number(cell) < Number(val))) return false;
    if (op === 'in' && !val.slice(1, -1).split(',').includes(String(cell))) return false;
  }
  return true;
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init.method || 'GET';
  const ok = (data, status = 200) => new Response(data === undefined ? '' : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (url.host === 'api.openai.com') {
    const form = init.body;
    const names = form.getAll('known_speaker_names[]');
    const file = form.get('file');
    openaiCalls.push({ names, file: file.name });
    if (failNext > 0) { failNext--; return ok({ error: { message: 'busy' } }, 503); }
    const part = Number(file.name.match(/part-(\d+)/)[1]);
    // Part 0: two unknown voices. Later parts: the service recognises them from the samples.
    // Part 2 also has a third, new person.
    const A = names.includes('S1') ? 'S1' : 'A', B = names.includes('S2') ? 'S2' : 'B';
    const segs = [{ speaker: A, text: `Alex part ${part}`, start: 0, end: 6 }, { speaker: B, text: `Bea part ${part}`, start: 6, end: 12 }];
    if (part === 2) segs.push({ speaker: 'A', text: 'Cam joins', start: 12, end: 20 });
    return ok({ text: segs.map(s => s.text).join(' '), segments: segs, duration: 30 });
  }
  if (url.pathname.startsWith('/storage/v1/object/')) {
    const path = url.pathname.replace(/^\/storage\/v1\/object\/(authenticated\/)?meeting-transcription-chunks\//, '').split('/').map(decodeURIComponent).join('/');
    if (method === 'GET') return files.has(path) ? new Response(files.get(path)) : ok({ message: 'nf' }, 404);
    if (method === 'POST') { files.set(path, new Uint8Array(await new Response(init.body).arrayBuffer())); return ok({}); }
    if (method === 'DELETE') { JSON.parse(init.body).prefixes.forEach(p => files.delete(p)); return ok([]); }
  }
  const m = url.pathname.match(/^\/rest\/v1\/(\w+)$/);
  if (m) {
    const rows = tables[m[1]];
    const params = [...url.searchParams.entries()];
    const hit = rows.filter(r => matches(r, params));
    if (method === 'GET') {
      let out = [...hit];
      const order = url.searchParams.get('order');
      if (order) { const [f, dir] = order.split('.'); out.sort((a, b) => (a[f] - b[f]) * (dir === 'desc' ? -1 : 1)); }
      if (url.searchParams.get('limit')) out = out.slice(0, Number(url.searchParams.get('limit')));
      return ok(out);
    }
    if (method === 'PATCH') { const patch = JSON.parse(init.body); hit.forEach(r => Object.assign(r, patch)); return ok(String(init.headers?.prefer || '').includes('representation') ? hit : undefined); }
    if (method === 'POST') { const row = JSON.parse(init.body); const i = rows.findIndex(r => r.id === row.id && r.idx === row.idx && r.job_id === row.job_id && row.id !== undefined || (row.job_id && r.job_id === row.job_id && r.idx === row.idx)); if (i >= 0) rows[i] = { ...rows[i], ...row }; else rows.push({ refs: [], speaker_count: 0, sealed: false, lease_until: null, ...row }); return ok(undefined, 201); }
    if (method === 'DELETE') { tables[m[1]] = rows.filter(r => !hit.includes(r)); return ok(undefined); }
  }
  throw new Error('unexpected fetch ' + method + ' ' + url);
};

const J = await import('../api/_lib/recapp-jobs.js');

test('background job transcribes every part in order with stable speakers', async () => {
  await J.createJob('job-test-1', 'en');
  for (let i = 0; i < 4; i++) {
    files.set(J.partPath('job-test-1', i), wav(30));
    await J.addPart('job-test-1', i, i * 30, 30);
  }
  await J.sealJob('job-test-1', 4);
  failNext = 1; // first call fails once: must retry, not lose the part
  const outcome = await J.runJob('job-test-1', { budgetMs: 60000, idleMs: 1000 });
  assert.equal(outcome, 'done');
  const st = await J.jobStatus('job-test-1');
  assert.equal(st.done, 4);
  assert.equal(st.failed.length, 0);
  const speakers = st.results.map(r => r.segments.map(s => `${s.speaker}:${s.text}`));
  assert.deepEqual(speakers[0], ['S1:Alex part 0', 'S2:Bea part 0']);
  assert.deepEqual(speakers[1], ['S1:Alex part 1', 'S2:Bea part 1']);
  assert.deepEqual(speakers[2], ['S1:Alex part 2', 'S2:Bea part 2', 'S3:Cam joins']);
  assert.equal(st.results[3].segments[0].start, 90); // times are meeting-relative
  // Voice samples were made and sent with later parts; part audio was deleted.
  assert.ok(openaiCalls.at(-1).names.includes('S1') && openaiCalls.at(-1).names.includes('S3'));
  assert.ok(files.has('recapp/job-test-1/ref-S1.wav'));
  assert.ok(![...files.keys()].some(k => /\d{5}\.wav$/.test(k)));
  // Lease released
  assert.equal(tables.recapp_jobs[0].lease_until, null);
});

test('a second runner backs off while one is working', async () => {
  await J.createJob('job-test-2', 'auto');
  tables.recapp_jobs.find(j => j.id === 'job-test-2').lease_until = new Date(Date.now() + 60000).toISOString();
  assert.equal(await J.runJob('job-test-2', { budgetMs: 1000 }), 'busy');
});

test('sliceWav cuts the right number of samples', () => {
  const clip = J.sliceWav(wav(10), 2, 5);
  assert.equal(clip.length, 44 + 3 * 16000 * 2);
});

test('Deepgram keeps speaker IDs across chunks and excludes reference audio', async t => {
  t.mock.method(Date, 'now', () => new Date('2027-02-27T00:00:00Z').getTime());
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  t.after(() => { delete process.env.DEEPGRAM_API_KEY; });
  const supabaseFetch = globalThis.fetch;
  const lengths = [];
  const word = (speaker, text, start, end) => ({ speaker, punctuated_word: text, start, end });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.host === 'supa.test') return supabaseFetch(input, init);
    assert.equal(url.host, 'api.deepgram.com');
    assert.equal(url.searchParams.get('diarize_model'), 'latest');
    assert.equal(url.searchParams.get('language_hint'), 'en');
    assert.equal(url.searchParams.get('mip_opt_out'), 'true');
    assert.equal(init.headers.Authorization, 'Token dg-test');
    const body = Buffer.from(await init.body.arrayBuffer());
    const duration = body.readUInt32LE(40) / 32000;
    lengths.push(duration);
    const words = duration === 30
      ? [word(0, 'Alex first.', 0, 6), word(1, 'Bea first.', 8, 14)]
      : [
        word(8, 'Reference Alex.', 0, 6),
        word(3, 'Reference Bea.', 6.75, 12.75),
        word(3, 'Bea returns.', 13.5, 19.5),
        word(9, 'Cam joins.', 21.5, 27.5),
        word(8, 'Alex returns.', 29.5, 35.5)
      ];
    return Response.json({ metadata: { duration }, results: { channels: [{ alternatives: [{ words }] }] } });
  });

  const id = 'job-deepgram';
  await J.createJob(id, 'en');
  for (let index = 0; index < 2; index++) {
    files.set(J.partPath(id, index), wav(30));
    await J.addPart(id, index, index * 30, 30);
  }
  await J.sealJob(id, 2);
  assert.equal(await J.runJob(id), 'done');
  assert.deepEqual(lengths, [30, 43.5]);
  assert.deepEqual((await J.jobStatus(id)).results[1].segments, [
    { speaker: 'S2', text: 'Bea returns.', start: 30, end: 36 },
    { speaker: 'S3', text: 'Cam joins.', start: 38, end: 44 },
    { speaker: 'S1', text: 'Alex returns.', start: 46, end: 52 }
  ]);
});

test('gpt-transcribe supplies text when speaker transcription is unavailable', async t => {
  t.mock.method(Date, 'now', () => new Date('2027-02-27T00:00:00Z').getTime());
  const { transcribeWithModels } = await import('../api/_lib/transcribe-core.js');
  const filesSent = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.host === 'api.deepgram.com') return new Response(null, { status: 503 });
    const form = init.body;
    assert.equal(form.get('model'), 'gpt-transcribe');
    assert.equal(form.get('response_format'), 'json');
    assert.deepEqual(form.getAll('languages[]'), ['es']);
    assert.equal(form.has('known_speaker_references[]'), false);
    assert.equal(form.get('prompt'), 'Project Atlas');
    filesSent.push(form.get('file').size);
    return Response.json({ text: 'Informe del proyecto.', usage: { type: 'duration', seconds: 30 } });
  });
  const audio = new File([wav(30)], 'meeting.wav', { type: 'audio/wav' });
  const options = { key: 'sk-test', language: 'es', prompt: 'Project Atlas' };
  const expected = { model: 'gpt-transcribe', text: 'Informe del proyecto.', segments: [], duration: 30 };
  assert.deepEqual(await transcribeWithModels(audio, options), expected);
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  t.after(() => { delete process.env.DEEPGRAM_API_KEY; });
  assert.deepEqual(await transcribeWithModels(audio, options), expected);
  assert.deepEqual(filesSent, [audio.size, audio.size]);
});
