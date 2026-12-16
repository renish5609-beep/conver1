# Live voice sessions (ElevenLabs Speech Engine)

Voice, Debate and Cold Open use ElevenLabs Speech Engines:

- ElevenLabs handles the audio: speech to text, turn-taking and the coach's
  voice.
- Conver's server writes each reply, using Anthropic.

There is one engine per voice: 19 in all, defined in `lib/speechEngines.js`
(`VOICE_DEFS`). They are named `"<namespace> — <voice key>"`.

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Conver server
  participant E as ElevenLabs
  participant A as Anthropic
  B->>S: POST /api/speech-engine-token(-guest) {mode, voiceKey, ...}
  S->>S: validate, quota, build prompt, store session (TTL)
  S->>E: getWebrtcToken(engine, participantName)
  S-->>B: token, maxMinutes
  B->>E: WebRTC (audio)
  E->>S: wss /speech-engine/ws/<key> (signed JWT)
  S->>S: verify JWT, look up session, check engine, start duration timer
  E->>S: transcript
  S->>A: stream reply (voice model, low effort)
  A-->>S: text deltas
  S-->>E: text, which E speaks
```

## What the server does, and does not do

- **Start-up**:
  - The server lists the account's engines, retrying with backoff, and picks
    the ones whose names start with `SPEECH_ENGINE_NAMESPACE`. If there are
    duplicates, it uses the oldest.
  - It attaches WebSocket handlers for them **after** it starts listening, so
    a slow or failing ElevenLabs never delays or blocks the site.
- **It never creates, updates or deletes engines.** Creating engines at
  start-up was the cause of the 2026-12-16 incident (duplicates on every
  restart, and staging attaching to production engines).
- **Phases** (shown in `/readyz` → `voice_sessions`):

  | Phase | Meaning |
  | --- | --- |
  | `disabled` | `SPEECH_ENGINE_MODE=off`, or no ElevenLabs key |
  | `discovering` | listing engines now |
  | `ready` | every voice has an engine |
  | `degraded` | some voices are missing |
  | `unprovisioned` | no engines in the namespace |
  | `failed` | listing failed after the retries |

  A voice without an engine answers 503 with a clear message. The rest of the
  app is unaffected.
- **WebSocket authentication**: every connection must carry ElevenLabs'
  signed JWT. That means:
  - HMAC-SHA256 with a key derived from the API key;
  - the issuer and subject are checked;
  - a 60-second leeway.

  The session it names must exist, must not have expired, and must belong to
  that engine. Otherwise the coach says the session has ended, and the
  connection closes.
- **Limits**:
  - members get `VOICE_SESSION_MAX_MINUTES` (20) per session and
    `USER_VOICE_SESSIONS_PER_DAY` (40);
  - guests get `GUEST_VOICE_MAX_MINUTES` (5) and
    `GUEST_VOICE_SESSIONS_PER_DAY` (3) per client.

  The duration timer ends the session on the server, whatever the browser
  does.
- **Guests cannot send a prompt.** Their mode and voice must be on the
  allowlist. Topic, person, role and setup are trimmed to fixed lengths and
  placed in the server's own prompt as data. Debate rounds are capped at 5.

## Incident review: resources created on 2026-12-16

The old server created engines on every start, so the account may hold
duplicate engines. Staging may also have created engines that point at the
wrong server. To review, with the production ElevenLabs key in your local
environment (read-only: list and get requests only):

```bash
node scripts/provision-speech-engines.cjs --created-on 2026-12-16 --check-drift
```

It prints, for each engine:

- the name, id and creation time;
- whether it is a duplicate (and which copy the server will use);
- with `--check-drift`, whether its WebSocket URL points at a different host
  than this deployment's `SPEECH_ENGINE_WS_BASE`.

Then, in the ElevenLabs dashboard, delete the duplicates you do not want.
Keep the oldest copy, which is the one the server uses. Deleting is
deliberately manual.

## Creating engines (explicit, separately authorised)

1. Choose the namespace and the public WebSocket base for the environment,
   for example `Conver Staging Speech Engine` and
   `wss://<staging-origin>/speech-engine/ws/`.
2. Do a dry run (lists only):

   ```bash
   SPEECH_ENGINE_NAMESPACE="Conver Staging Speech Engine" node scripts/provision-speech-engines.cjs
   ```

3. Create only the missing engines:

   ```bash
   SPEECH_ENGINE_NAMESPACE="Conver Staging Speech Engine" node scripts/provision-speech-engines.cjs --apply --confirm "Conver Staging Speech Engine"
   ```

   The script:
   - refuses to run if listing fails;
   - lists again before each create;
   - continues past individual failures;
   - exits with status 2 if any create failed. Run it again to finish.
4. Restart the server, or wait for its next discovery, and check that
   `/readyz` shows `ready`.

The script tags new engines `conver`, and sets a maximum duration and a
first-message override. Existing engines keep whatever they were created
with: in particular, they may allow the client to override the first spoken
line. For guests, that is limited by the quota and the duration cap. Changing
it means updating the engines, which this code does not do automatically.

## Tests

Tests never contact ElevenLabs. The real SDK class is loaded, with its network
methods replaced (`scripts/fixtures/server-stubs.cjs`):

- `npm run test:integration` covers discovery, duplicates, phases, JWT
  verification (invalid, expired and wrong-issuer tokens are refused), the
  guest allowlist and quota, the guest prompt end to end, engine mismatch,
  apology on AI failure, and shutdown.
- `npm run test:unit` covers the provisioning script's dry run, confirmation,
  re-listing and partial failure.
