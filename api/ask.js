import { ownerOnly } from './_lib/auth.js';
import { respond } from './_lib/openai.js';

export const config = { runtime: 'edge' };

export default ownerOnly(async (request) => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const key = process.env.OPENAI_API_KEY;
  if (!key) return json({ error: 'AI service is not configured.' }, 503);
  try {
    const { question, transcript, summary = '' } = await request.json();
    if (!question?.trim() || !transcript?.trim()) return json({ error: 'Question and transcript are required.' }, 400);
    const answer = await respond(key, {
      instructions: 'Answer only from the supplied meeting notes. If the answer is not present, say that it was not discussed. Be concise and cite the relevant wording or topic without inventing details.',
      input: `Summary:\n${summary}\n\nTranscript:\n${transcript}\n\nQuestion: ${question}`
    });
    return json({ answer });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Question failed.' }, error?.status || 500);
  }
});
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
