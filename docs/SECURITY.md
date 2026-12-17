# Security

## Reporting

Email appconver@gmail.com. Please do not open a public issue for a
vulnerability.

## Secrets

- **Where keys live**: every provider key is read only by the server, from
  environment variables (Render → Environment). None is sent to the browser.
  Browsers get short-lived tokens instead: a Deepgram temporary key, and
  ElevenLabs single-use or WebRTC tokens.
- **Public by design**: the Supabase **anon** key is served at
  `/api/config.js`. Row level security decides what it can reach.
- **What must never be committed**: `.env`, `.env.*` (except `.env.example`),
  signing files (`*.p12`, `*.p8`, `*.mobileprovision`, `*.pem`, `*.keystore`)
  and `supabase/.temp/` are all gitignored.
  - `npm run lint` fails on credential-shaped strings in tracked files.
  - A full-history scan on 2026-12-16 found only the anon key.
- **Logs**: `lib/log.js` masks any field whose name looks like a secret,
  token, password, cookie or email. It also scrubs key- and JWT-shaped
  values from messages.
  - The configuration is logged as presence and length only.
  - Auth failures log the reason, never the token.

## Controls

| Area | Control | Where |
| --- | --- | --- |
| Authentication | Bearer token verified with Supabase on every `/api/user/*` route; queries filtered by the verified user id | `server.js` `requireAuth` |
| Authorisation in the database | Row level security: own rows only; anon sees nothing; counters are server-only | `supabase/migrations/…0200…`, `…0400…` |
| Account lifecycle | Rate-limited sign-in and recovery; generic recovery answer (no account enumeration); typed-confirmation deletion that removes rows and the auth user; full export | `server.js`, `public/index.html` |
| Rate limits | Per client, per route: chat 40/min, speech 60/min, auth 20/15 min, contact 5/h, voice tokens 10/min, guest visits 30/h, account export and deletion | `lib/limits.js`, `.env.example` |
| Quotas | Guest chat 200/day, guest voice 3/day (5 min each), member voice 40/day (20 min each); optional daily AI token budget | `lib/limits.js`, `lib/ai.js` |
| Client identity | Right-most `X-Forwarded-For` entry by default (cannot be forged); `TRUSTED_PROXY_HOPS` or `CLIENT_IP_HEADER` once measured; IPv6 keyed by /64 | `lib/clientIp.js` |
| Input validation | Message roles and sizes, last message must be the user's, `max_tokens` clamped, email and password formats, session field sizes, `client_id` format, guest prompt fields trimmed and allowlisted | `server.js`, `lib/voiceSessions.js` |
| Output handling | Provider error text is never passed to the browser; user and AI text is escaped before insertion (`escHtml`) | `lib/ai.js`, `public/index.html` |
| Headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, COOP, `Permissions-Policy` (microphone and camera for this site only), HSTS in production, `no-store` on the API, `no-cache` on pages | `lib/security.js`, `server.js` |
| CSP | Report-only by default (`CSP_MODE=enforce` to enforce); reports go to `/api/csp-report`; `npm run lint` checks that every third-party load is listed | `lib/security.js`, `scripts/check-csp-origins.cjs` |
| CORS | Same-origin and listed origins only; other origins cannot make state-changing calls (403) | `lib/security.js` `originGuard` |
| Supply chain | Exact-version CDN scripts with Subresource Integrity (hashes taken from the CDN's bytes, checked equal to the npm packages; lint fails if one is missing); `npm audit` gate in CI; test-only packages kept apart in `tests/` | |
| Voice WebSocket | JWT verified on every connection; session must exist, be unexpired and match the engine; duration enforced on the server | `lib/speechEngines.js`, `lib/voiceSessions.js` |
| Operations | `/internal/metrics` answers 404 unless `METRICS_TOKEN` is set and presented (constant-time compare); graceful shutdown | `server.js` |

## Setting the client-IP depth on Render

Render adds the connecting address to `X-Forwarded-For`, and keeps any value
the client sent. Its documentation does not state how many proxy hops there
are. Community reports also mention Cloudflare's `True-Client-IP`. So the
server does not assume a depth:

1. Deploy, make one request, then find the `client_ip_shape` log line. It
   records:
   - how many entries `X-Forwarded-For` had;
   - which of `True-Client-IP`, `CF-Connecting-IP` and `X-Real-IP` were
     present.

   It never records the addresses themselves.
2. If requests arrive with exactly one entry more than the client sent, set
   `TRUSTED_PROXY_HOPS=1`. If `True-Client-IP` is always present and set by
   the edge, `CLIENT_IP_HEADER=true-client-ip` is an alternative. Only use it
   if a client-sent value is overwritten, which you can test with
   `curl -H 'True-Client-IP: 1.2.3.4'` and the log.
3. Until then, the right-most entry is used. It cannot be forged, but if it is
   a proxy address, all clients share one limit.

`scripts/api-integration.cjs` covers forged headers, hop counts and
IPv6 grouping.

## Residual risks (accepted or pending)

1. **`'unsafe-inline'` in `script-src`.** About 190 inline event handlers in
   `public/index.html` need it. That weakens the CSP against injected
   markup, but output escaping is the main defence. Moving the handlers to
   `addEventListener` would let the CSP be enforced without it.
2. **Limits are kept in memory, on one instance.** Restarts reset them, and
   more than one instance would multiply them. A shared store is needed
   before scaling out.
3. **Existing Speech Engines may allow a client first-message override.** A
   guest could choose the coach's first spoken sentence. Quotas and the
   5-minute cap limit this, and new engines are created with an explicit
   override policy. Changing existing engines needs an authorised ElevenLabs
   update.
4. **The Supabase fallback in the page.** Only if `/api/config.js` fails to
   load at all does the page fall back to the production project's public
   URL and anon key. That script is served by the same server as the page,
   so this happens only when the server itself is unreachable. A deployment
   whose config has no Supabase gets an inert client: accounts show as
   unavailable, and the page never contacts another environment's project.
   `browser-flows` checks this.
5. **Deepgram model improvement.** Unless requests opt out, Deepgram may keep
   audio to improve its models. This is a cost and privacy decision for the
   owner: see `docs/LEGAL_REVIEW_NOTES.md`.
