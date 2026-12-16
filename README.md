# Conver — AI public-speaking coach

Conver helps people practise interviews, pitches, debates and everyday
conversations. You answer in text or by voice, and an AI coach scores clarity,
confidence and persuasion, explains what worked, and shows a stronger version.
Live voice sessions let you talk with a coach, debate a motion, or practise
opening a conversation with a stranger.

## Stack

- **Server**: Node.js 22 + Express (`server.js`, `lib/`). It keeps every
  provider key server-side.
- **Web app**: vanilla HTML/CSS/JS in `public/`, with no build step. `/app` is
  the app and `/` is the marketing site.
- **iOS**: a Capacitor shell that loads `https://conver.services/app`.
- **Providers**:
  - Anthropic Claude: feedback and coach replies.
  - Supabase: accounts and data.
  - Deepgram and ElevenLabs: speech to text.
  - ElevenLabs: coach voices and live voice sessions.
  - Resend: contact email.
  - Render: hosting.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces connect.

## Run it locally

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in only what you need. Every key is optional for booting:

- without Supabase, the account routes answer 503 and guest mode still works;
- without Anthropic, the AI routes report that AI is unavailable;
- without ElevenLabs or Deepgram, voice features are unavailable.

```bash
npm run config:check
```

That prints the configuration with secrets masked, and any problems.

```bash
npm start
```

Open http://localhost:3000/app.

## Tests

No test needs credentials or network access. Providers are replaced in-process
(`scripts/fixtures/server-stubs.cjs`), Anthropic is a local fake
(`scripts/fixtures/fake-anthropic.cjs`), and outbound requests are refused.

```bash
npm run test:deps
```

```bash
cd tests && npx playwright install chromium
```

| Command | What it covers |
| --- | --- |
| `npm run lint` | Every JS file and inline script parses. No credential-shaped strings are committed. Third-party scripts are pinned. UI contracts from before the redesign are preserved. |
| `npm run test:unit` | Speech-recognition start/stop race. Speech Engine provisioning script. |
| `npm run test:integration` | API auth and ownership, validation, limits and quotas, client-IP handling, AI error mapping, timeouts and budget, security headers and CORS, health and readiness, export and deletion, idempotent saves, Speech Engine discovery, WebSocket auth, guest voice persona, graceful shutdown. |
| `npm run test:db` | Applies `supabase/migrations` to a throwaway PostgreSQL and checks row level security, constraints, the atomic counter, cascade deletion and preservation of historical scores. Needs the PostgreSQL server binaries. |
| `npm run test:e2e` | jsdom and real-Chromium journeys: navigation, guest practice, failures, sign-in entry, password reset, deletion, export, layout from 320 to 1920px. |
| `npm run test:accessibility` | axe-core WCAG 2.2 A/AA scan of 28 views at 1440 and 390px. |
| `npm test` | Unit plus integration. |
| `npm run check` | Everything. |

CI (`.github/workflows/ci.yml`) runs all of these on every push, with no
secrets and with outbound traffic blocked.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flows, trust boundaries |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Environments, staging, release gates, deploy, rollback, troubleshooting |
| [docs/SECURITY.md](docs/SECURITY.md) | Controls, limits, secrets, residual risks |
| [docs/SPEECH_ENGINE.md](docs/SPEECH_ENGINE.md) | Live voice sessions, provisioning, incident review |
| [supabase/README.md](supabase/README.md) | Database migrations and how to apply them |
| [docs/IOS_RELEASE_CHECKLIST.md](docs/IOS_RELEASE_CHECKLIST.md) | iOS audit and device test plan |
| [docs/LEGAL_REVIEW_NOTES.md](docs/LEGAL_REVIEW_NOTES.md) | Policy decisions for the owner |
| [.env.example](.env.example) | Every environment variable, with its default |
| [CONVER_PRODUCTION_READINESS_REPORT.md](CONVER_PRODUCTION_READINESS_REPORT.md) | Current release status |

## Features

- **Practice Lab**: written or spoken answers, scored with strengths,
  improvements and a stronger rewrite.
- **Voice**: a live spoken conversation with a coach.
- **Debate**: argue a motion against an AI opponent.
- **Cold Open**: practise starting a conversation with a stranger.
- **Warm-up, Question Bank, Daily Challenge**: short drills.
- **Real-time practice**: on-device camera feedback on eye contact and
  expression.
- **Insights and History**: trends, skill breakdown, saved sessions.
- **Six coaches**: Blaze, Echo, Sage, Nova, Rex and Luna.
- **Account**: password reset, data export, and immediate account deletion.
