// Deepgram labels speakers within each request. Put the meeting's reference
// samples before the recording so those labels can be matched to Recapp IDs.
export const DEEPGRAM_MODEL = 'deepgram-nova-3';
const SILENCE_SECONDS = 0.75;

export async function transcribeWithDeepgram(audio, { key, language, knownNames, knownRefs, timeoutMs }) {
  const { body, refs, offset } = await prepareAudio(audio, knownNames, knownRefs);
  const url = new URL('https://api.deepgram.com/v1/listen');
  url.search = new URLSearchParams({
    model: 'nova-3', language: 'multi', diarize_model: 'latest', smart_format: 'true', mip_opt_out: 'true'
  });
  if (language && language !== 'auto') url.searchParams.set('language_hint', language);
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: `Token ${key}`, 'Content-Type': body.type || 'application/octet-stream' },
    body, signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw Object.assign(new Error('Speaker transcription failed.'), { status: response.status });
  const data = await response.json();
  const words = data.results?.channels?.[0]?.alternatives?.[0]?.words;
  const billedDuration = data.metadata?.duration;
  if (!Array.isArray(words) || !Number.isFinite(billedDuration) || billedDuration < offset ||
      words.some(word => !Number.isInteger(word.speaker) || !Number.isFinite(word.start) || !Number.isFinite(word.end))) {
    throw new Error('Speaker transcription returned an incomplete response.');
  }
  const matches = matchSpeakers(words, refs);
  const segments = [];
  for (const word of words) {
    // Words whose midpoint falls in the reference audio must never appear in
    // the transcript, nor contribute to the meeting's playback timestamps.
    if ((word.start + word.end) / 2 < offset) continue;
    const text = word.punctuated_word || word.word;
    if (!text) continue;
    const speaker = matches.get(word.speaker) || `deepgram-${word.speaker}`;
    const start = Math.max(0, word.start - offset);
    const end = Math.max(start, word.end - offset);
    const previous = segments.at(-1);
    if (previous?.speaker === speaker && start - previous.end < 1.2 && previous.text.length + text.length < 420) {
      previous.text += ' ' + text;
      previous.end = Math.max(previous.end, end);
    } else {
      segments.push({ speaker, text, start, end });
    }
  }
  return {
    model: DEEPGRAM_MODEL, segments, text: segments.map(segment => segment.text).join(' '),
    duration: billedDuration - offset, billedDuration
  };
}

function matchSpeakers(words, refs) {
  const candidates = new Map();
  for (const ref of refs) {
    const totals = new Map();
    let speech = 0;
    for (const word of words) {
      const overlap = Math.min(ref.end, word.end) - Math.max(ref.start, word.start);
      if (overlap <= 0) continue;
      totals.set(word.speaker, (totals.get(word.speaker) || 0) + overlap);
      speech += overlap;
    }
    const best = [...totals].find(([, seconds]) => seconds >= 0.5 && seconds > speech * 0.75);
    if (best) {
      const [speaker] = best;
      const labels = candidates.get(speaker) || [];
      candidates.set(speaker, [...labels, ref.label]);
    }
  }
  // A cluster that claims multiple references is ambiguous. Leave it anonymous.
  return new Map([...candidates].filter(([, labels]) => labels.length === 1).map(([speaker, [label]]) => [speaker, label]));
}

async function prepareAudio(audio, names, samples) {
  if (!samples.length) return { body: audio, refs: [], offset: 0 };

  const recording = wavPcm(Buffer.from(await audio.arrayBuffer()));
  if (!recording) throw new Error('Speaker references require a mono PCM WAV recording.');

  const refs = [];
  const parts = [];
  const silence = Buffer.alloc(Math.round(recording.rate * SILENCE_SECONDS) * 2);
  const bytesPerSecond = recording.rate * 2;
  let bytes = 0;
  for (const [index, sample] of samples.entries()) {
    const encoded = /^data:audio\/(?:wav|x-wav|wave);base64,([A-Za-z0-9+/=]+)$/i.exec(sample)?.[1];
    if (!encoded || encoded.length > 4_000_000) continue;
    const clip = wavPcm(Buffer.from(encoded, 'base64'));
    if (!clip || clip.rate !== recording.rate || clip.pcm.length < 2 * bytesPerSecond ||
        clip.pcm.length > 10 * bytesPerSecond) continue;
    refs.push({ label: names[index], start: bytes / bytesPerSecond, end: (bytes + clip.pcm.length) / bytesPerSecond });
    parts.push(clip.pcm, silence);
    bytes += clip.pcm.length + silence.length;
  }
  if (!refs.length) return { body: audio, refs, offset: 0 };
  const length = bytes + recording.pcm.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(recording.rate, 24);
  header.writeUInt32LE(bytesPerSecond, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(length, 40);
  return { body: new Blob([header, ...parts, recording.pcm], { type: 'audio/wav' }), refs, offset: bytes / bytesPerSecond };
}

function wavPcm(wav) {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return null;
  let rate = 0;
  for (let position = 12; position + 8 <= wav.length;) {
    const id = wav.toString('ascii', position, position + 4);
    const size = wav.readUInt32LE(position + 4);
    const start = position + 8;
    if (start + size > wav.length) return null;
    if (id === 'fmt ' && size >= 16) {
      if (wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1 || wav.readUInt16LE(start + 14) !== 16) return null;
      rate = wav.readUInt32LE(start + 4);
      if (rate < 8000 || rate > 192000) return null;
    }
    if (id === 'data' && rate && size > 0 && size % 2 === 0) return { rate, pcm: wav.subarray(start, start + size) };
    position = start + size + (size & 1);
  }
  return null;
}
