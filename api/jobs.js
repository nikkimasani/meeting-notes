import { waitUntil } from '@vercel/functions';
import { json, options } from './_lib/http.js';
import { isServer, ownerOnly } from './_lib/auth.js';
import {
  addPart, cleanupOldJobs, createJob, jobsConfigured, jobStatus, partPath, runJob, sealJob, signUpload, stalledJobs
} from './_lib/recapp-jobs.js';

// Background transcription for imported recordings.
//   POST {action:'create', id, language}           start a job
//   POST {action:'part-url', id, idx}              one-time upload URL for part idx
//   POST {action:'part', id, idx, start, duration} part uploaded → queue it
//   POST {action:'seal', id, total}                no more parts are coming
// Everything except ?check=1 needs the owner's sign-in (or the server's own secret).
//   GET  ?id=…&after=n                             progress + finished parts after n
//   GET  ?check=1                                  is this set up?
//   GET  ?cron=1  (Vercel cron, every minute)      restart stalled jobs, clean up old ones

const ID = /^[A-Za-z0-9_-]{6,64}$/;

function runAndContinue(id, origin) {
  return runJob(id, { budgetMs: 240000 })
    .then(outcome => {
      if (outcome === 'budget') {
        return fetch(`${origin}/api/jobs`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.CRON_SECRET || ''}` }, body: JSON.stringify({ action: 'kick', id }),
          signal: AbortSignal.timeout(15000)
        }).catch(() => {});
      }
    })
    .catch(error => console.error(JSON.stringify({ event: 'recapp_job_run_failed', id, error: error.message })));
}

export async function GET(request) {
  const url = new URL(request.url);
  if (url.searchParams.get('check') === '1') return json(request, { configured: jobsConfigured() });
  if (!jobsConfigured()) return json(request, { error: 'Background transcription is not set up.' }, 503);
  if (url.searchParams.get('cron') === '1') {
    if (!isServer(request)) return json(request, { error: 'Unauthorized.' }, 401);
    const ids = await stalledJobs();
    ids.forEach(id => waitUntil(runAndContinue(id, url.origin)));
    const removed = await cleanupOldJobs().catch(() => 0);
    return json(request, { restarted: ids.length, removed });
  }
  return readJob(request);
}

const readJob = ownerOnly(async (request) => {
  const url = new URL(request.url);
  const id = url.searchParams.get('id') || '';
  if (!ID.test(id)) return json(request, { error: 'Missing job id.' }, 400);
  const status = await jobStatus(id, Number(url.searchParams.get('after') ?? -1));
  if (!status) return json(request, { error: 'Job not found.' }, 404);
  // Checking in also wakes a job that stopped (e.g. after a server restart).
  if (status.waiting && !status.running) waitUntil(runAndContinue(id, url.origin));
  return json(request, status);
});

export const POST = ownerOnly(async (request) => {
  if (!jobsConfigured()) return json(request, { error: 'Background transcription is not set up.' }, 503);
  const origin = new URL(request.url).origin;
  let body;
  try { body = await request.json(); } catch { return json(request, { error: 'Bad request.' }, 400); }
  const { action, id } = body || {};
  if (!ID.test(String(id || ''))) return json(request, { error: 'Missing job id.' }, 400);
  const idx = Number(body.idx);
  const validIdx = Number.isInteger(idx) && idx >= 0 && idx < 5000;
  try {
    if (action === 'create') {
      await createJob(id, String(body.language || 'auto').slice(0, 12));
      return json(request, { ok: true });
    }
    if (action === 'part-url') {
      if (!validIdx) return json(request, { error: 'Bad part number.' }, 400);
      return json(request, { url: await signUpload(partPath(id, idx)) });
    }
    if (action === 'part') {
      const start = Number(body.start), duration = Number(body.duration);
      if (!validIdx || !(start >= 0) || !(duration > 0 && duration <= 60)) return json(request, { error: 'Bad part.' }, 400);
      await addPart(id, idx, start, duration);
      waitUntil(runAndContinue(id, origin));
      return json(request, { ok: true });
    }
    if (action === 'seal') {
      await sealJob(id, Number(body.total) || null);
      waitUntil(runAndContinue(id, origin));
      return json(request, { ok: true });
    }
    if (action === 'kick') {
      waitUntil(runAndContinue(id, origin));
      return json(request, { ok: true });
    }
    return json(request, { error: 'Unknown action.' }, 400);
  } catch (error) {
    return json(request, { error: error.message || 'Something went wrong.' }, 500);
  }
});

export const OPTIONS = options;
