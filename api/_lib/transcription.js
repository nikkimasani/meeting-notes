import { DEEPGRAM_MODEL } from './deepgram.js';
import { PLAIN_MODEL, transcribeWithModels } from './transcribe-core.js';

const MODEL_COST_PER_MINUTE_USD = {
  [DEEPGRAM_MODEL]: 0.31 / 60,
  [PLAIN_MODEL]: 0.0045,
  'gpt-4o-transcribe-diarize': 0.006
};

export async function transcribeAudio(audio, { language = 'auto', durationSeconds = 0, requestId = crypto.randomUUID() } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('AI service is not configured.');
  const result = await transcribeWithModels(audio, { key, language, requestId, timeoutMs: 70000 });
  const { segments, model } = result;
  const duration = result.duration || Number(durationSeconds) || 0;
  const transcript = segments.length
    ? segments.map(item => `[${stamp(item.start)}] ${item.speaker}: ${item.text}`).join('\n\n')
    : result.text.trim();
  const estimatedCostUsd = ((result.billedDuration ?? duration) / 60) * MODEL_COST_PER_MINUTE_USD[model];
  return { transcript, segments, duration, model, estimatedCostUsd };
}

function stamp(seconds) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
