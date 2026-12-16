# Conver — AI Conversation Intelligence

AI-powered platform that analyzes how you communicate. Evaluates clarity, confidence, and persuasion, then delivers actionable feedback and improved responses to help you perform better in interviews, pitches, debates, and everyday conversations.

## Stack

- **Backend**: Node.js + Express (API proxy — keeps your key server-side)
- **Frontend**: Vanilla HTML/CSS/JS (no build step needed)
- **AI**: Claude (claude-sonnet-4-20250514) via Anthropic API

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Add your API key

```bash
cp .env.example .env
```

Open `.env` and replace the placeholder with your real key:

```
ANTHROPIC_API_KEY=sk-ant-your-key-here
PORT=3000
```

Get a key at [console.anthropic.com](https://console.anthropic.com).

### 3. Run it

```bash
npm start
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## Deploy to Railway (recommended — free tier available)

1. Push this folder to a GitHub repo
2. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub
3. Add `ANTHROPIC_API_KEY` as an environment variable in Railway's dashboard
4. Done — Railway auto-detects Node and runs `npm start`

## Deploy to Render

1. Push to GitHub
2. New Web Service → connect repo
3. Build Command: `npm install`
4. Start Command: `npm start`
5. Add `ANTHROPIC_API_KEY` environment variable

## Deploy to Fly.io

```bash
fly launch
fly secrets set ANTHROPIC_API_KEY=sk-ant-...
fly deploy
```

---

## Tests

All checks run locally without credentials or network access. No test talks to
Anthropic, ElevenLabs, Supabase or Resend: the server tests replace those clients
in-process (`scripts/fixtures/server-stubs.cjs`) and refuse every outbound request.

Test-only tools are installed outside the repository, so they never become app
dependencies:

```bash
npm install --prefix /tmp/conver-test-deps --no-save jsdom@30.0.1 css-tree css-mediaquery lottie-web@5.12.2 @elevenlabs/client @supabase/supabase-js@2 @mediapipe/face_mesh @mediapipe/camera_utils @mediapipe/control_utils axe-core@4 playwright
```

```bash
/tmp/conver-test-deps/node_modules/.bin/playwright install chromium
```

```bash
export NODE_PATH=/tmp/conver-test-deps/node_modules CONVER_LIB_DIR=/tmp/conver-test-deps/node_modules
```

| Command | What it covers |
| --- | --- |
| `python3 scripts/verify-ui-preservation.py` | No original element IDs, handlers, form fields, functions, routes or auth checks removed; dependencies and native config unchanged |
| `node scripts/entry-smoke.cjs` | Sign-in entry, saved sessions, OAuth and verification callbacks, iOS shell |
| `node scripts/server-smoke.cjs` | API auth, per-user data ownership, validation, size and rate limits, behaviour with no keys |
| `node scripts/ui-smoke.cjs public/index.html` | Navigation, coaches, settings, renderers (jsdom) |
| `node scripts/mobile-ui-smoke.cjs`, `node scripts/sharp-ui-smoke.cjs`, `node scripts/landing-smoke.cjs` | Mobile layout cascade, component shapes, public site |
| `node scripts/a11y-scan.cjs` | axe-core WCAG 2.2 A/AA scan of the site, sign-in and every main page at 1440 and 390px |
| `node scripts/browser-flows.cjs` | Guest journeys in real Chromium (Playwright): practice feedback, failures, scoring honesty, Back, onboarding, layout from 320 to 1920px |

`browser-flows.cjs` boots `server.js` itself with no keys and supplies the AI's
reply as a fixture only for the flows that need one.

## Configuration

Besides the keys in `.env.example`, the server reads `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`,
`DEEPGRAM_API_KEY` and `RATE_LIMIT_TRUSTED_HOPS`. Every one is optional for
booting: without Supabase, account routes answer 503; without Anthropic, the AI
routes say so; without ElevenLabs, live voice is unavailable and the rest of the
app works.

---

## Features

- **Practice Lab** — Submit a response draft, get scored on Clarity / Confidence / Persuasion with specific strengths, improvements, and a rewritten stronger version
- **AI Companion** — Live chat with your selected AI coach
- **Briefing** — Set session context that feeds into all AI responses
- **AI Profiles** — 6 coaches: Blaze, Echo, Sage, Nova, Rex, Luna
- **Insights** — Score trends and session breakdown
- **History** — Full session log
