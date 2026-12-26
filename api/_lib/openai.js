// Used for notes, chat and follow-up emails. Can be overridden in Vercel with a
// model that accepts reasoning effort (requests below send it).
export const NOTES_MODEL = process.env.NOTES_MODEL || 'gpt-6-luna';

// Below the functions' 120 s limit, so a slow answer returns an error the app can show.
const TIME_LIMIT_MS = 110000;

export async function respond(key, body, signal = AbortSignal.timeout(TIME_LIMIT_MS)) {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: NOTES_MODEL, reasoning: { effort: 'low' }, ...body }),
    signal
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error?.message || `AI request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  const text = answerText(data.output);
  if (!text) throw Object.assign(new Error('The AI returned an empty response.'), { status: 502 });
  return text;
}

/** For requests with a JSON schema. Asks once more if the answer isn't valid JSON. */
export async function respondJson(key, body) {
  const signal = AbortSignal.timeout(TIME_LIMIT_MS);
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await respond(key, body, signal);
    try { return JSON.parse(text); } catch { /* ask again */ }
  }
  throw Object.assign(new Error('The AI returned an unreadable answer. Please try again.'), { status: 502 });
}

/** The model can send working notes ("commentary") as a separate message before its answer. */
function answerText(output) {
  const messages = (output || []).filter(item => item.type === 'message' && item.phase !== 'commentary');
  const answer = messages.findLast(item => item.phase === 'final_answer') || messages.at(-1);
  return (answer?.content || []).filter(part => part.type === 'output_text').map(part => part.text).join('').trim();
}
