# Agentic Radio DJ — Project Context

## Project Overview

Agentic Radio DJ is a Next.js app where an Eve agent programmes themed Spotify shows from natural-language briefs. Each show is an ordered set of real tracks with short DJ intros (text, not audio). The browser streams the build, persists the result, and plays back via the Spotify Web Playback SDK.

---

## Rules

- **Never commit directly to main.** Create a feature or fix branch and open a PR.
- **Before pushing, verify only intended files are staged.** Run `git status` and `git diff --cached --name-only` before every commit.
- **Run lint and build locally before opening a PR.** From `dj-app/`: `npm run lint` and `npm run build`.

Project-specific:

- **App code lives in `dj-app/`.** The Vercel deploy root is `dj-app/`, not the repo root.
- **Local dev must use `127.0.0.1`, not `localhost`.** PKCE stores the verifier in `localStorage`; the callback must share the same origin (`dj-app/app/page.tsx` redirects `localhost` → `127.0.0.1`).
- **Never log Spotify user tokens or full briefs.**
- **Keep `dj-app/lib/show.ts` in sync with `dj-app/agent/tools/finalize_show.ts`.** The player mirrors the agent Zod schema — do not import across the boundary.
- **Spotify access in Development mode is dashboard-allowlist only** (≤25 users). There is no in-app allowlist; `resolveSpotifyUserId` accepts any valid `/me` response.

---

## Architecture

```
Browser (PKCE + Web Playback SDK, or guest with no token)
  → POST /api/show (optional x-spotify-user-token, NDJSON stream)
  → brief classifier (fresh briefs only, fail-closed)
  → Eve /eve/v1/session (Vercel OIDC internal hop)
  → agent tools → Spotify Client Credentials
  → Show JSON → browser (localStorage persistence)
```

- **Frontend:** Next.js 16 App Router, React 19, Tailwind 4
- **Auth:** Spotify PKCE (browser); Vercel OIDC (Eve internal); user token forwarded on build via `x-spotify-user-token`
- **API:** `/api/show`, `/api/exclusions` (legacy/unused path), `/eve/v1/*`
- **Compute:** Vercel Functions + Fluid Compute (`maxDuration=300` on show route)
- **Agent:** Eve 0.11.6, Claude Haiku 4.5 via Vercel AI Gateway
- **Persistence:** Browser `localStorage` (shows); dev-only `shows.jsonl` from `finalize_show`
- **CI/CD:** Vercel Git deploy. GitHub Actions only for patching: Playwright smoke tests on each Vercel deployment and a daily Dependabot auto-merge job (see *Dependency updates* below). Evals and lint are not run in CI.

---

## Repository Structure

```
vercel-agentic-dj/
├── .github/                          # PR/issue templates, Dependabot config, smoke tests + workflows
├── app_layout.md                     # Directory map and request flow
├── CLAUDE.md                         # This file
├── README.md                         # Project README
└── dj-app/                           # Deployable Next.js + Eve app
    ├── agent/
    │   ├── agent.ts                  # Eve model config (anthropic/claude-haiku-4.5)
    │   ├── instructions.md           # Agent system prompt + output contract
    │   ├── channels/eve.ts           # localDev + vercelOidc + Spotify token pass-through
    │   ├── tools/
    │   │   ├── search_tracks.ts      # Spotify search; flags library matches
    │   │   └── finalize_show.ts      # Validate + emit Show JSON
    │   └── skills/
    │       ├── build_energy_arc.md
    │       └── write_dj_patter.md
    ├── app/
    │   ├── page.tsx                  # Main UI
    │   ├── callback/page.tsx         # OAuth callback
    │   └── api/
    │       ├── show/route.ts         # Build orchestration (NDJSON stream)
    │       └── exclusions/route.ts   # Exists but not used by current exclusion path
    ├── components/                   # ShowBuilder, WebPlayer, ShowView, etc.
    └── lib/                          # Spotify helpers, show types, persistence
```

---

## Key Patterns

### Show wire protocol

`POST /api/show` streams NDJSON — one JSON object per line:

| Event | Payload | When |
|-------|---------|------|
| `session` | `{ sessionId }` | First line — browser can re-attach if stream drops |
| `status` | `{ phase }` | Build phase updates for the live feed |
| `seed` | `{ name, artist }` | Surprise-me only — the Liked Song anchor |
| `show` | `{ show }` | Terminal success — finished Show JSON |
| `error` | `{ message }` | Terminal failure |

Once streaming starts, HTTP status stays 200; failures after the first byte are in-band `error` lines. Pre-stream auth/input failures use real 4xx codes.

### Build request modes

- `{ brief, excludeKnown?, count? }` — fresh brief (count 4–20, default 9). **Guests** may use this without a token; `excludeKnown` requires connect.
- `{ surpriseMe: true, count, excludeKnown? }` — random Liked Song seed (**connect required**)
- `{ resumeSessionId }` — re-attach to an Eve session (**connect required**; guests cannot resume)

### Brief classifier

Fresh briefs run through `lib/brief-classifier.ts` (Haiku via AI Gateway) before Eve. Fail closed on error. Rejects with **422**. Gateway user: `spotify:{id}` or `guest:{ipHash}`.

### Rate limits

- Connected fresh/surprise: WAF id `dj-build`, key = Spotify user id
- Guest fresh: WAF id `dj-build-guest`, key = client IP
- Resumes: exempt

### Auth header

Browser sends `x-spotify-user-token` on every build. Route validates via Spotify `/me` and keys WAF rate limits on the Spotify user id (not the rotating access token). When `excludeKnown: true`, the same token is forwarded to Eve session creation for `search_tracks` to flag library matches.

### Exclusion flow

Active path: UI toggle → token forwarded to Eve → `search_tracks` flags Liked Songs / top tracks per candidate. The `/api/exclusions` route and `exclusion-store.ts` exist but are not wired into the current build flow.

### Eve channel

`agent/channels/eve.ts` composes `localDev()` + `vercelOidc()` and lifts `spotifyUserToken` from the session-create header into session auth for tools.

### Agent skills

Loaded on demand via Eve `load_skill`:

- `build_energy_arc` — how to sequence slots into a show
- `write_dj_patter` — DJ persona / voice guide

---

## Testing

| Level | Tool | Scope |
|-------|------|-------|
| Agent evals | `npm run eval` / `eval:smoke` | Show builds — schema, dupes, URIs, refusal, seed, library exclusion, soft LLM judges |
| Unit | `npm run test` | Brief classifier, exclusion helpers, brief formatters (mocked / pure) |
| Integration | — | Not implemented |
| E2E | — | Not implemented |

Local validation:

```bash
cd dj-app
npm run lint
npm run build
npm run test              # unit tests (free)
npm run eval:smoke        # one agent build (~60s); needs Gateway + Spotify creds
npm run eval exclude-known surprise-exclude  # user-token paths; needs EVAL_SPOTIFY_REFRESH_TOKEN
```

Eval harness lives in `evals/` (17 evals). Suggested local gate: `npm run test` + `eval:smoke` + `eve eval refusal`. Full quality suite on demand with `npm run eval` — no CI workflow required. Needs AI Gateway (agent + judge) and Spotify client credentials. User-token evals need `EVAL_SPOTIFY_REFRESH_TOKEN` (rotated tokens cached in `.eval-spotify-token.json`). URI checks fail closed when `EVAL_REQUIRE_SPOTIFY=1`.

---

## Dependency updates

- `.github/dependabot.yml`: monthly, grouped updates for `dj-app/`, the smoke tests and GitHub Actions; 3-day `cooldown`; **major versions are ignored** (proposed separately, never auto-merged).
- `.github/workflows/dependabot-automerge.yml` (daily): merges a Dependabot PR only when its latest commit is ≥3 days old (security fixes too; the owner can waive this with the `skip-cooloff` label), every check passed, and each Vercel deployment of it has a passing `smoke` check.
- `.github/smoke/` + `.github/sites.json`: Playwright smoke tests (page loads, title/heading, no JS errors, no failed same-origin requests). They only load pages: never call `/api/show` or anything that spends AI Gateway or Spotify quota. Previews need the `VERCEL_BYPASS_DJ_APP` repo secret.
- `dj-app/vercel.json` `ignoreCommand`: only changes under `dj-app/` trigger a deploy.
- `eve` pins `ai` to an exact beta, so `ai` can only move with an `eve` upgrade.

---

## Git Workflow

**Branch strategy:** Feature branches → PR → merge to main.

```
main                    ← production; protected
└── feature/<slug>      ← feature work
└── fix/<slug>          ← bug fixes
```

---

## Deployment

- **Platform:** Vercel, root directory `dj-app`
- **Eve:** Co-located via `withEve` in `next.config.ts` — routes at `/eve/v1/*`, no separate agent host
- **Spotify:** Register prod redirect URI; maintain dashboard allowlist in Development mode
- **WAF:** Rate-limit rule ID `dj-build`, keyed on Spotify user id
- **AI Gateway:** Budget and rate limits configured in Vercel dashboard; OIDC auth in production (no API key in repo)

---

## Common Pitfalls & Constraints

- **`localhost` vs `127.0.0.1`** — breaks PKCE callback; always use `127.0.0.1` in dev
- **WAF rate limits** — do not run locally without `firewallHostForDevelopment`
- **Scope changes** — adding OAuth scopes requires the user to reconnect Spotify
- **Stale route comments** — `route.ts` mentions "five allowlisted users"; actual limit is Spotify dashboard User Management (≤25 in Development mode)
- **Show route timeout** — 120s abort budget; platform `maxDuration` is 300s as safety margin
- **Premium required** — Web Playback SDK needs Spotify Premium; free accounts can build but not play in-browser

### Planned (not implemented)

Lane 2 hardening in `temp.md`: guest resume, `dj-classify` WAF (optional — spend cap + IP limit suffice). Guest fresh builds and brief classifier are **implemented**.

---

## Updating this document

Keep this file aligned with the codebase. Stale context is worse than no context.
