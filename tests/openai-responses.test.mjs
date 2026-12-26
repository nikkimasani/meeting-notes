import assert from 'node:assert/strict';
import test from 'node:test';

process.env.OPENAI_API_KEY = 'test-key';
process.env.CRON_SECRET = 'server-secret'; // the routes need a sign-in or the server's own secret
delete process.env.NOTES_MODEL;
const { respond, respondJson } = await import('../api/_lib/openai.js');

const message = (text, phase) => ({ type: 'message', role: 'assistant', ...(phase ? { phase } : {}), content: [{ type: 'output_text', text }] });

function mockOpenAI(t, outputs) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    requests.push(JSON.parse(init.body));
    const next = outputs[Math.min(requests.length, outputs.length) - 1];
    return next instanceof Response ? next : Response.json({ output: next });
  });
  return requests;
}
const post = (body) => new Request('https://recapp.test/api', { method: 'POST', headers: { authorization: 'Bearer server-secret' }, body: JSON.stringify(body) });

test('every AI route uses a supported model and reads the answer, not the working notes', async t => {
  const answer = { subject: 'Recap', body: 'Thanks', title: 'Launch plan' };
  const requests = mockOpenAI(t, [[
    { type: 'reasoning', summary: [] }, message('Need to output JSON.', 'commentary'), message(JSON.stringify(answer), 'final_answer')
  ]]);
  const notes = await import('../api/notes.js');
  const followup = await import('../api/followup.js');
  const chat = await import('../api/chat.js');
  const analyze = await import('../api/analyze.js');
  const ask = await import('../api/ask.js');

  for (const response of [
    await notes.POST(post({ transcript: '[0:00] Sam: Hello' })),
    await followup.POST(post({ context: 'Notes' })),
    await analyze.default(post({ transcript: 'Hello' }))
  ]) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), answer);
  }
  for (const response of [
    await chat.POST(post({ context: 'Notes', messages: [{ role: 'user', content: 'Who?' }] })),
    await ask.default(post({ question: 'Who?', transcript: 'Hello' }))
  ]) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: JSON.stringify(answer) });
  }
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.model, 'gpt-6-luna');
    assert.deepEqual(request.reasoning, { effort: 'low' });
  }
});

test('answers without a phase still work', async t => {
  mockOpenAI(t, [[message('Plain answer')]]);
  assert.equal(await respond('key', { input: 'Hi' }), 'Plain answer');
});

test('working notes alone count as an empty answer', async t => {
  mockOpenAI(t, [[message('Thinking', 'commentary')]]);
  await assert.rejects(respond('key', { input: 'Hi' }), { status: 502 });
});

test('unreadable JSON is retried once, then reported', async t => {
  const recovered = mockOpenAI(t, [[message('{"a":1}</extra>')], [message('{"a":1}')]]);
  assert.deepEqual(await respondJson('key', { input: 'Hi' }), { a: 1 });
  assert.equal(recovered.length, 2);
  t.mock.restoreAll();
  const failed = mockOpenAI(t, [[message('not json')]]);
  await assert.rejects(respondJson('key', { input: 'Hi' }), { status: 502 });
  assert.equal(failed.length, 2);
});

test('service errors keep their status and are not retried', async t => {
  const requests = mockOpenAI(t, [Response.json({ error: { message: 'Slow down' } }, { status: 429 })]);
  await assert.rejects(respondJson('key', { input: 'Hi' }), { status: 429, message: 'Slow down' });
  assert.equal(requests.length, 1);
});
