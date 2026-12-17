# Configuring the Anthropic key on Render and running the live test

The key lives only on Render. It never goes into the repository, a chat, a
file, or the machine that runs the test. The test drives the deployed
staging site in a browser, the same way a user would.

## Why production needs this branch, not only a new key

The code now on `main`, which production runs, hardcodes `claude-sonnet-4-5`
in `server.js`. That model was retired on 2026-11-30, so every AI call fails
whatever key is set. This branch reads the model from `ANTHROPIC_MODEL`,
defaulting to `claude-opus-5-5`. **A new key fixes production only once this
branch is deployed.** Staging comes first.

## 1. Create two keys in the Claude Console

1. Sign in at console.anthropic.com.
2. Optional but recommended: create a workspace per environment, for example
   `conver-staging` and `conver-production`. Give each a monthly spend limit
   under its workspace settings. A key belongs to one workspace, so a leaked
   staging key cannot spend production's budget.
3. Create one API key in each workspace, named for where it lives, such as
   `render-conver-staging` and `render-conver-production`.
4. Copy each key straight into Render (steps 2 and 4). Do not save it
   anywhere else; the Console shows it only once.
5. After production uses its new key, revoke the old one in the Console.

## 2. Create the staging service on Render

Render dashboard → **New** → **Web Service** → this repository
(`renish5609-beep/conver1`):

| Setting | Value |
| --- | --- |
| Name | `conver-staging` (the URL becomes `https://conver-staging.onrender.com`, or with a suffix if taken) |
| Branch | `claude/quirky-cori-vukvbf` |
| Region | Ohio, the same as production |
| Build command | `npm ci` |
| Start command | `npm start` |
| Instance type | Free |
| Health check path | `/healthz` (under Advanced) |

Under **Environment variables**, add exactly these:

| Key | Value | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | |
| `APP_ORIGIN` | `https://conver-staging.onrender.com` | the URL Render shows for the service |
| `ANTHROPIC_API_KEY` | the **staging** key | paste directly from the Console |
| `AI_DAILY_TOKEN_BUDGET` | `100000` | caps staging's daily spend in the app itself |
| `METRICS_TOKEN` | a random value, e.g. from `openssl rand -hex 24` | lets the test read usage and cost |
| `SPEECH_ENGINE_MODE` | `off` | voice sessions off |

Leave these **unset** on staging:
- `ELEVENLABS_API_KEY`: the test refuses to run while it is set, so ElevenLabs cannot be reached;
- `DEEPGRAM_API_KEY`;
- `RESEND_API_KEY`;
- any `SPEECH_ENGINE_ID_*`.

For the AI test, Supabase can stay unset too: guests use the AI features.
To test accounts as well, use a separate staging Supabase project
(`docs/DEPLOYMENT.md`), never production's.

Create the service. When the deploy is live, open
`https://conver-staging.onrender.com/readyz`. It should show:
- `"ai": "ok"`;
- `"tts": "not_configured"`;
- `"voice_sessions": "not_configured"`;
- `"models": { "chat": "claude-opus-5-5", ... }`.

## 3. Run the live test

From any computer with Node 22 and this branch checked out:

```bash
npm ci && npm run test:deps
```

```bash
(cd tests && npx playwright install chromium)
```

```bash
METRICS_TOKEN=<the staging METRICS_TOKEN> npm run test:live:ai -- --target https://conver-staging.onrender.com
```

`METRICS_TOKEN` is optional. Without it the test still runs, and you can read
usage on the Console's Usage page. The ANTHROPIC key is not needed on this
computer.

What it does:
1. It refuses production hosts. It refuses a target whose `/readyz` shows AI
   unconfigured or ElevenLabs configured.
2. As a guest, with synthetic text, it runs:
   - a Practice Lab analysis;
   - a Companion reply;
   - a Warmup question;
   - a Warmup grade.
3. A workflow passes only when the app renders a real model response.
4. It prints usage and estimated cost from staging's own metrics.

That is about five model calls, typically a few cents.

Expected ending: `6/6 live checks passed against https://conver-staging.onrender.com (model claude-opus-5-5)`.

If a free instance was asleep, the first `/readyz` can take up to a minute.
Run the command again if it times out.

### Optional: structured interview, debate and coaching checks

Add `--structured` to run six more model calls, each made by the app's own
function with synthetic input:

```bash
METRICS_TOKEN=<the staging METRICS_TOKEN> npm run test:live:ai -- --target https://conver-staging.onrender.com --structured
```

| Check | App function | Calls | The reply must |
| --- | --- | --- | --- |
| Interview follow-up | `_rtGenerateNextInterviewQuestion` | 1 | be one question ending in `?`, with no preamble or label, under 400 characters, and be what the app shows (not its stock fallback question) |
| Debate openings | `getDebateOpenings` (coach and opponent) | 2 | be spoken text that ends a sentence, with no `*stage directions*`, JSON or markdown |
| Debate scoring | `scoreDebate` | 1 | be a JSON object with `clarity`, `persuasion`, `confidence` from 1 to 10, and non-empty `verdict`, `top_strength`, `top_improvement`, `pressure_response`; the app renders three scores and saves a Debate session |
| Coaching conversation scoring | `scoreVoiceSession` | 1 | be a JSON object with `clarity`, `confidence`, `persuasion` from 1 to 10 (`storytelling`, `conciseness` optional, same range), and non-empty `verdict`, `arc`, `top_strength`, `top_improvement`; the app renders and saves a Voice Session |
| Coach notes | `generateCoachNotes` | 1 | be a JSON object whose `notes` holds exactly 3 entries, each with non-empty `text` and a `pattern` of at most 3 words; the app shows them |

How it fails closed:
- **Exact call counts.** A wrapper around the page's `callAI` records each raw
  reply. A check with fewer or more calls than listed fails. A seventh call
  is refused in the page, and the last line reports `N of 6 calls`.
- **Cut-off replies fail.** A reply that stops at `max_tokens` is an error
  from the server, and the check fails with "The AI reply was cut off", even
  where the app would quietly use a fallback (the interview question does).
  A reply that ends mid-sentence or mid-JSON fails its contract.
- **No clamping.** The app accepts numeric strings and clamps scores to 0–10.
  The check accepts numeric strings too, but fails on a missing, non-numeric
  or out-of-range score.
- **Dependent steps fail too.** Coach notes need two saved sessions. If
  debate and coaching scoring fail, coach notes make no call and fail as
  well.

The input is synthetic: an interview answer, three debate arguments with two
opposing counters, and a four-turn coaching conversation (in
`scripts/ai-live-check.cjs`). Every reply checked is the model's.

**Budget.** The default token budget is unchanged: in local mode
`AI_DAILY_TOKEN_BUDGET` is 60000 unless `LIVE_TOKEN_BUDGET` is set, and in
`--target` mode it is the target's own. Each structured call is roughly
1,000–3,000 input tokens (the scoring rubric is long) plus up to 1,000 output
tokens. So the full run is about 11 calls and roughly 15,000–40,000 tokens,
which fits the default. If the budget runs out, the remaining checks fail with
the daily-limit message. Raise `LIVE_TOKEN_BUDGET` rather than skipping
checks.

Expected ending with `--structured`: `12/12 live checks passed against …`.

**Not covered (gaps).** These features call the AI but are not checked,
because they depend on the microphone, the camera, or a live voice session:
- Real-Time interview **scoring** (`endRealTimeSession`), which mixes the AI
  scores with camera metrics. Only its follow-up question is checked.
- Debate rebuttal rounds (`stopDebateListening`), which start from
  speech-to-text. Their reply contract is the same as the openings.
- Cold Open (`stopCOListening`, `endColdOpen`) and the live Voice Session
  replies (`startVoiceSession`, `_veUnlockAudio`). The coaching **score** of a
  conversation is checked.
- Tone analysis (`analyzeTone`, `detectTone`), Warmup voice start
  (`startWarmupVoice`), and the daily challenge (`renderDailyChallenge`).
- Streaming replies to the Speech Engine (`/api/voice`), text-to-speech and
  speech-to-text. ElevenLabs and Deepgram are never contacted by this test.

Offline, `node scripts/ai-live-check-test.cjs` tests the contracts against
good, malformed, cut-off and out-of-range replies. With `--browser` it also
runs the structured checks against a local fake API three ways: replies that
meet each contract (12/12), malformed replies (each check fails with its
reason), and replies stopped at `max_tokens` (each check fails). Mutation
tests confirmed that loosening a contract, or ignoring a failed call, makes
these tests fail. They run in `npm run check`, with no key and no network.

### If something fails

Staging's logs are in Render → `conver-staging` → **Logs**. Search for
`anthropic_error`, which gives the status and a hint and never the key.

| Symptom | Likely cause |
| --- | --- |
| `anthropic_error` with status 401 | Wrong or revoked key: paste it again in Render |
| status 404 / `not_found_error` on the model | The key's organization cannot use that model: set `ANTHROPIC_MODEL` to one it can |
| status 429 | Rate limit, or the workspace spend limit was reached |
| The app says the daily AI limit was reached | `AI_DAILY_TOKEN_BUDGET` was reached: raise it, or wait for the UTC day to roll over |
| `Refusing: the target has ElevenLabs configured` | Remove `ELEVENLABS_API_KEY` from staging, or set `SPEECH_ENGINE_MODE=off` |

## 4. Production, when this branch is released

Render → `conver` (production) → **Environment**:
1. `ANTHROPIC_API_KEY` already exists. **Edit** it and paste the
   **production** key.
2. Add `AI_DAILY_TOKEN_BUDGET` with your chosen cap, and `METRICS_TOKEN` with
   a new random value.
3. Optionally add `ANTHROPIC_MODEL`. The default is `claude-opus-5-5`.
4. Delete `GMAIL_USER` and `GMAIL_APP_PASSWORD`. Nothing reads them since
   nodemailer was removed, and a stored, unused credential is still a
   liability. Revoke that app password in the Google account too.
5. Choose **Save only**. The code on `main` cannot use the key (it calls the
   retired model), so a redeploy now changes nothing. The values take effect
   with the deploy that the merge triggers.

   **Save and deploy** would redeploy the current build with the new values.
   **Save, rebuild, and deploy** would rebuild first. See [Render: environment
   variables](https://render.com/docs/configure-environment-variables).

After the merge deploys, check `https://conver.services/readyz` for
`"ai": "ok"`. Do one Practice Lab analysis yourself as a guest. The live test
refuses production by design; one manual check there is enough.
