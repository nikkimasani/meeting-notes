import assert from 'node:assert/strict';
import test from 'node:test';

process.env.SUPABASE_URL = 'https://supa.test';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.OPENAI_API_KEY = 'sk-test';
process.env.VEXA_API_KEY = 'vexa-test';
process.env.CRON_SECRET = 'server-secret';
process.env.RECAPP_OWNER_IDS = 'owner-id, second-id';

const ACCOUNTS = { 'owner-token': 'owner-id', 'stranger-token': 'someone-else' };
let outside = []; // calls to anything but the sign-in check
let signInDown = false;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url !== 'https://supa.test/auth/v1/user') {
    outside.push(url);
    return Response.json({}, { status: 500 });
  }
  if (signInDown) throw new TypeError('network');
  const token = new Headers(init.headers).get('authorization').replace('Bearer ', '');
  return ACCOUNTS[token] ? Response.json({ id: ACCOUNTS[token] }) : Response.json({}, { status: 401 });
};

const load = async (path) => import(`../api/${path}.js`);
const routes = {
  me: ['GET', (await load('me')).GET],
  notes: ['POST', (await load('notes')).POST],
  chat: ['POST', (await load('chat')).POST],
  followup: ['POST', (await load('followup')).POST],
  transcribe: ['POST', (await load('transcribe')).POST],
  ask: ['POST', (await load('ask')).default],
  analyze: ['POST', (await load('analyze')).default],
  'health?deep=1': ['GET', (await load('health')).GET],
  bot: ['POST', (await load('bot')).POST],
  'bot?id=google_meet/abc-defg-hij': ['GET', (await load('bot')).GET],
  'bot?id=google_meet/abc-defg-hij&audio=1': ['GET', (await load('bot')).GET],
  jobs: ['POST', (await load('jobs')).POST],
  'jobs?id=meeting-1': ['GET', (await load('jobs')).GET],
  'transcription-jobs/create': ['POST', (await load('transcription-jobs/create')).POST],
  'transcription-jobs/status?id=1': ['GET', (await load('transcription-jobs/status')).GET],
  'transcription-jobs/usage': ['GET', (await load('transcription-jobs/usage')).GET]
};
const call = (path, token) => {
  const [method, handler] = routes[path];
  return handler(new Request(`https://recapp.test/api/${path}`, {
    method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(method === 'POST' ? { body: '{"action":"kick","id":"meeting-1"}' } : {})
  }));
};

test('every route that spends credits or returns meeting data refuses strangers', async () => {
  for (const path of Object.keys(routes)) {
    outside = [];
    assert.equal((await call(path)).status, 401, `${path} without a sign-in`);
    assert.equal((await call(path, 'made-up')).status, 401, `${path} with an invalid sign-in`);
    assert.equal((await call(path, 'stranger-token')).status, 403, `${path} with another app's account`);
    assert.deepEqual(outside, [], `${path} called a service for a stranger`);
  }
});

test('the owner gets in', async () => {
  assert.deepEqual(await (await call('me', 'owner-token')).json(), { ok: true });
  assert.equal((await call('notes', 'owner-token')).status, 400); // past the sign-in: asks for a transcript
});

test('sign-in works without the background-processing key', async () => {
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  ACCOUNTS['second-token'] = 'second-id';
  assert.equal((await call('me', 'second-token')).status, 200);
  process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
});

test('the refusal says it is about the sign-in, so the app does not confuse it with a provider error', async () => {
  assert.equal((await (await call('notes')).json()).signIn, true);
});

test('the server can call itself', async () => {
  assert.equal((await call('me', 'server-secret')).status, 200);
});

test('nobody gets in when the owner is not configured or the check is down', async () => {
  const saved = process.env.RECAPP_OWNER_IDS;
  process.env.RECAPP_OWNER_IDS = '';
  assert.equal((await call('me', 'owner-token')).status, 503);
  process.env.RECAPP_OWNER_IDS = saved;
  signInDown = true;
  assert.equal((await call('me', 'not-seen-before')).status, 503);
  signInDown = false;
});

test('set-up checks stay open and reveal no meeting data', async () => {
  const jobs = await (await load('jobs')).GET(new Request('https://recapp.test/api/jobs?check=1'));
  assert.deepEqual(await jobs.json(), { configured: true });
  const bot = await (await load('bot')).GET(new Request('https://recapp.test/api/bot?check=1'));
  assert.deepEqual(await bot.json(), { configured: true, provider: 'vexa' });
});
