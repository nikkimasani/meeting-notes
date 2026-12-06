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
  const url = new URL(typeof input === 'string' ? input : input.url);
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
