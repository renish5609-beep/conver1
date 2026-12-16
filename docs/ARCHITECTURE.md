# Architecture

```mermaid
flowchart LR
  subgraph Client["Browser or iOS shell (WKWebView)"]
    APP["/app (public/index.html)"]
    MP["MediaPipe face mesh<br/>(on device)"]
  end

  subgraph Render["Render web service (server.js)"]
    API["Express API<br/>lib/config, lib/security, lib/limits,<br/>lib/clientIp, lib/log"]
    AI["lib/ai.js<br/>Anthropic client"]
    SE["lib/speechEngines.js<br/>discovery + WebSocket attach"]
    VS["lib/voiceSessions.js<br/>session store + handler"]
  end

  SB[("Supabase<br/>Auth + Postgres (RLS)")]
  ANT["Anthropic API"]
  EL["ElevenLabs<br/>TTS, Scribe STT,<br/>Speech Engine"]
  DG["Deepgram STT"]
  RS["Resend"]
  CDN["jsDelivr<br/>(pinned libraries)"]

  APP -- "HTTPS /api/*" --> API
  APP -- "supabase-js: sign-up,<br/>reset, session refresh" --> SB
  APP -- "audio (short-lived token)" --> DG
  APP -- "audio (single-use token)" --> EL
  APP -- "scripts" --> CDN
  APP --- MP
  API -- "service role" --> SB
  API --> AI --> ANT
  API -- "TTS, tokens" --> EL
  API -- "temporary keys" --> DG
  API -- "contact mail" --> RS
  EL -- "wss /speech-engine/ws/... (signed JWT)" --> SE
  SE --> VS --> AI
```

## Request paths

**Written practice.**
1. The page posts the conversation to `/api/chat`.
2. The server validates it:
   - the last message must be the user's;
   - size limits apply;
   - the per-client rate limit applies, plus a daily quota for guests.
3. It calls Anthropic through `lib/ai.js`. That file owns the model choice,
   effort, timeouts, retries, server-side fallbacks, the daily token budget and
   usage accounting.
4. Errors come back as stable codes (`ai_busy`, `ai_timeout`,
   `ai_unavailable`, …). Provider text never reaches the browser.

**Spoken answers.**
1. `ScribeSTT` in the page asks the server for a short-lived Deepgram key
   (`/api/deepgram-token`).
2. If that fails, it asks for an ElevenLabs single-use token
   (`/api/stt-token`). As a last resort it uses the browser's own speech
   recognition.
3. Audio goes straight from the browser to the provider. The server never
   sees it.
4. A generation counter makes start and stop safe to call in any order (see
   `scripts/stt-lifecycle-test.cjs`).

**Live voice sessions (Voice, Debate, Cold Open).** See
[SPEECH_ENGINE.md](SPEECH_ENGINE.md). In short:
1. The page asks for a session token. Members use
   `/api/speech-engine-token`; guests use the strictly limited
   `/api/speech-engine-token-guest`.
2. The page connects to ElevenLabs with WebRTC.
3. ElevenLabs connects back to this server over a WebSocket signed with a
   JWT.
4. The server keeps the session's prompt and limits in memory, and streams
   each reply from Anthropic.

**Accounts.**
- Sign-in goes through the server (`/api/auth/signin`, rate-limited).
- Sign-up, the reset-link landing and token refresh use supabase-js in the
  page. The page learns which Supabase project to use from `/api/config.js`.
- Every `/api/user/*` route checks the access token with Supabase and acts
  only on that user's rows.
- The database enforces the same rule with row level security
  (`supabase/migrations`).

## Trust boundaries

| Boundary | Control |
| --- | --- |
| Browser → API | Origin allowlist for non-GET calls (`lib/security.js`); per-client limits keyed on the client IP chosen by `lib/clientIp.js`; bearer tokens checked on every user route |
| API → Supabase | Service-role key only on the server; every query filtered by the verified user id |
| Database | Row level security: own rows only; `app_stats` and `increment_stat` server-only |
| ElevenLabs → API (WebSocket) | JWT signed with a key derived from the ElevenLabs API key, issuer and audience checked, 60s leeway; engine id must match the session |
| Guest voice prompts | Built on the server from allowlisted modes and voices and length-limited fields; the browser cannot send a system prompt |
| Third-party scripts | Pinned versions; Subresource Integrity once checked against the CDN (`scripts/cdn-integrity.cjs`) |

## State

All rate limits, quotas, voice sessions and the AI daily budget are kept in
memory, in a single process. That is correct for one Render instance. Running
more than one instance needs a shared store (for example Redis) first.

## Configuration

Everything is read once at start-up by `lib/config.js`. Invalid production
settings (for example a non-HTTPS `APP_ORIGIN`) stop the server rather than
run half-configured. `.env.example` documents every variable, and
`npm run config:check` prints the resolved values with secrets masked.
