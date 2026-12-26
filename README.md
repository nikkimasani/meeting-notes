# Meeting Notes PWA

> Cloudflare version: [meeting-notes-cloudflare](https://github.com/nikkimasani/meeting-notes-cloudflare) · https://meeting-notes-cloudflare.pages.dev

A privacy-focused meeting workspace for recording, speaker-aware transcription, AI summaries, action items, decisions, follow-up emails, searchable organization, and cross-device sync.

## Features

- Mobile-safe recording with consent, pause, wake lock, and upload safeguards
- Speaker diarization with timestamped segments and editable speaker names
- AI summaries, decisions, risks, open questions, action items, and follow-up agendas
- Editable action owners, due dates, priorities, and completion tracking
- Meeting types, attendees, agendas, folders, tags, favorites, archive, and analytics
- Search, sharing, follow-up email drafting, calendar export, Markdown, JSON, CSV, text, and print-to-PDF
- Optional Supabase account sync and installable PWA behavior
- Durable background transcription with per-chunk checkpoints, retries, progress, and monthly cost estimates

## Run

```bash
npm install
npm run dev
```

## Deploy

- Vercel: import the repository, run `npm run build`, and publish `dist`.
- Set `OPENAI_API_KEY` in Vercel for transcription and AI features.
- Set `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `RECAPP_OWNER_IDS` in Vercel. Only the Supabase user ids listed there (separated by commas) can use transcription, notes, chat and the notetaker. With none listed, the server refuses everyone.
- For background transcription, follow [docs/BACKGROUND_TRANSCRIPTION.md](docs/BACKGROUND_TRANSCRIPTION.md). The direct transcription endpoint remains available as a fallback.

Microphone access requires HTTPS.
