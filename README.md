# Dadsbot

A patient voice interviewer a parent can simply talk to. Every conversation is recorded, transcribed, summarised and folded into a running life story the family can read.

**v2 (Nov 2026)** is a rewrite. v1 (turn-based Gemini audio uploads, ~21k lines) lives in git history on `main` before the v2 merge.

## How it works

**Storyteller** (e.g. Dad) gets a personal link `/t/<link>`. No login, no app. One big *Start talking* button, then a natural conversation:

- Voice is **OpenAI Realtime over WebRTC** (`gpt-realtime-2.1`). The browser connects straight to OpenAI with a short-lived secret minted by `/api/talk/start`, so it feels like a phone call. Semantic voice-activity detection (eagerness `low`, tuned for people who pause mid-thought) decides when they've finished. They can interrupt the bot.
- Before each conversation the server builds the interviewer's instructions (`lib/interviewer.ts`) from: the family's background notes, the life-story notes so far, the last five conversation summaries, and the family's "ask about" topics. Second and later conversations pick up where they left off.
- If they say they're tired / done, the bot says goodbye and calls an `end_conversation` tool; the page ends itself. There's also an *I'm done for today* button and *Pause*.
- **Durability:** the transcript is saved ~1.5s after every change (`/api/talk/save`, merge never shrinks it). Both voices are mixed and recorded with MediaRecorder and uploaded in 10-second chunks (`/api/talk/audio`). A dropped connection auto-reconnects into the same conversation (the bot says "sorry, we got cut off"). A closed tab is finished automatically after 10 minutes of silence.
- Screen wake lock keeps the phone awake. Plain-language errors with step-by-step mic-permission help for iPhone/Android.

**Family** signs in at `/` with `FAMILY_PASSCODE`:

- Storytellers dashboard → per person: Conversations, Life story (editable), Ask about (topic queue, ticked off automatically when covered), Settings & link (rotate link, voice, background).
- Each conversation: title, summary, highlights, audio player + download, full transcript, copy transcript, rewrite summary, hide (never deleted).

**After each conversation** (`lib/process.ts`): audio chunks are stitched into one file per recording segment; `gpt-5.4-mini` writes title/summary/highlights, marks covered topics, and rewrites the life-story notes (People / Places / Life so far / Stories told / Threads to follow up), keeping every earlier fact.

## Storage

Everything is files in one blob store (`lib/store.ts`), under the `v2/` prefix:

```
people/<pid>.json                 person (name, callName, about, voice, linkId, topics)
people/<pid>/story.md             life-story notes
people/<pid>/sessions/<sid>.json  one conversation (turns, status, summary, audio parts)
links/<linkId>.json               talk link -> person
audio/<sid>/chunks/SSS-NNNNN.ext  10s recording chunks (segment, sequence)
audio/<sid>/part-SSS.ext          stitched recording per segment
```

- `STORAGE=supabase` (default when `SUPABASE_URL` + key are set): private Supabase Storage bucket `STORAGE_BUCKET` (default `dadsbot-stories`, created automatically). No database tables needed.
- `STORAGE=local`: a folder (`.data/`, or `LOCAL_DATA_DIR`). Run entirely on your own machine.

v1's data (Supabase tables `sessions`, `conversation_turns`, bucket `lgxscwrjtzbclfuguojf`) is untouched.

## Environment

| Var | |
|---|---|
| `OPENAI_API_KEY` | required (realtime voice + summaries) |
| `FAMILY_PASSCODE` | required, the family sign-in |
| `AUTH_SECRET` | 32+ random chars, signs the family cookie |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | for Supabase storage (service/secret key) |
| `STORAGE`, `STORAGE_BUCKET`, `LOCAL_DATA_DIR` | optional, see above |
| `REALTIME_MODEL`, `TRANSCRIBE_MODEL`, `SUMMARY_MODEL` | optional overrides (`gpt-realtime-2.1`, `gpt-4o-transcribe`, `gpt-5.4-mini`) |
| `APP_TIMEZONE` | optional, default `America/New_York` |

`GET /api/health` reports which are present (never values).

## Develop & test

```bash
npm install
npm run dev                      # http://localhost:3000
npm run check                    # types + unit tests + build
STORAGE=local npx next start -p 3123 &
OPENAI_API_KEY=... node scripts/make-test-voice.mjs     # builds tests/fixtures/storyteller.wav once
APP=http://localhost:3123 FAMILY_PASSCODE=... node scripts/e2e-voice.mjs
```

`e2e-voice.mjs` is the real test: a synthetic 77-year-old storyteller (OpenAI TTS) is injected as the microphone and holds a live conversation with the interviewer, then the script checks transcript, recording, auto-end, summary, life story and topic coverage. `PERSON_URL=...` reuses a person to test memory across conversations. `scripts/screens.mjs` screenshots every page at phone/desktop, light/dark.

Note: Chrome's `--use-fake-device-for-media-stream` hangs under automation on macOS, hence the getUserMedia shim. Run these outside the Claude Code command sandbox (WebAudio fails inside it).

## Deploy

Vercel project `dadsbot` (team amolsarvas-projects). Set the env vars above for Production, then `vercel deploy --prod`.
