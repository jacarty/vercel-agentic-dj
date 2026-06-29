# App layout

Agentic Radio DJ — directory map and request flow. The deployable app lives in **`dj-app/`** (Vercel root directory).

## Directory tree

```
vercel-agentic-dj/
├── README.md
├── CLAUDE.md
├── app_layout.md                   # this file
└── dj-app/                         # Next.js + Eve — `vercel deploy` ships this dir
    ├── agent/                      # Eve discovers and compiles this
    │   ├── agent.ts                # model config (anthropic/claude-haiku-4.5 via AI Gateway)
    │   ├── instructions.md         # producer brief + output contract (always on)
    │   ├── channels/
    │   │   └── eve.ts              # localDev + vercelOidc; lifts x-spotify-user-token into session auth
    │   ├── tools/                  # filename = tool name; Zod schema + execute, no registration
    │   │   ├── search_tracks.ts    # Spotify search; flags Liked Songs / top tracks when token present
    │   │   └── finalize_show.ts    # validate + emit Show JSON (dev: append to shows.jsonl)
    │   └── skills/                 # Markdown playbooks loaded on demand via load_skill
    │       ├── build_energy_arc.md # how to sequence slots into a show
    │       └── write_dj_patter.md  # DJ persona / voice guide
    ├── app/                        # Next.js App Router
    │   ├── layout.tsx              # fonts, theme toggle, analytics
    │   ├── page.tsx                # main UI — connect, build, play
    │   ├── callback/page.tsx       # Spotify OAuth callback (PKCE)
    │   ├── globals.css
    │   └── api/
    │       ├── show/route.ts       # build orchestration — NDJSON stream to browser
    │       └── exclusions/route.ts # legacy; not wired into current exclusion path
    ├── components/
    │   ├── ShowBuilder.tsx         # brief form, surprise me, exclude toggle, build stream
    │   ├── ShowView.tsx            # tracklist + on-air highlight
    │   ├── WebPlayer.tsx           # Spotify Web Playback SDK + device picker
    │   ├── SavePlaylistButton.tsx  # export show as private playlist
    │   ├── LikeTrackButton.tsx     # save/remove now-playing track
    │   └── ThemeToggle.tsx
    ├── lib/
    │   ├── show.ts                 # Show type — keep in sync with finalize_show.ts
    │   ├── show-persistence.ts     # localStorage restore for last show
    │   ├── spotify-auth.ts         # browser PKCE OAuth + token refresh
    │   ├── spotify-library.ts      # Liked Songs fetch; surprise-me seed picker
    │   ├── spotify-likes.ts        # save/remove Liked Songs
    │   ├── spotify-playlist.ts     # create private playlist from show
    │   └── exclusion-store.ts      # legacy; unused by current build flow
    ├── public/
    ├── next.config.ts              # withEve — mounts agent at /eve/v1/*
    ├── package.json
    └── .env.example
```

Eve routes are served at **`/eve/v1/*`** on the same host as the player. The browser never calls Eve directly — only `/api/show` does, via an internal same-origin hop authenticated with Vercel OIDC (prod) or loopback (dev).

## Request flow

```mermaid
flowchart TB
  subgraph browser [Browser]
    UI[page.tsx + components]
    PKCE[spotify-auth.ts PKCE]
    WPS[Web Playback SDK]
  end

  subgraph next [dj-app Next.js]
    ShowRoute["/api/show"]
    Eve["/eve/v1/*"]
    Agent[agent/ Eve runtime]
  end

  Spotify[(Spotify API)]

  UI -->|login| PKCE
  PKCE --> Spotify
  UI -->|"POST brief optional token"| ShowRoute
  ShowRoute --> Classify[brief classifier]
  Classify --> ShowRoute
  ShowRoute -->|"WAF dj-build or dj-build-guest"| ShowRoute
  ShowRoute -->|OIDC or loopback| Eve
  Eve --> Agent
  Agent -->|search_tracks Client Credentials| Spotify
  Agent -->|search_tracks user token when excludeKnown| Spotify
  Agent -->|finalize_show| ShowRoute
  ShowRoute -->|NDJSON session/status/show/error| UI
  UI --> WPS
  WPS --> Spotify
```

### Build path (`POST /api/show`)

1. Browser sends the listener's Spotify access token in `x-spotify-user-token`.
2. Route validates via Spotify `/me`, rate-limits on user id (WAF rule `dj-build`).
3. Route creates or resumes an Eve session on `/eve/v1/session`.
4. When `excludeKnown: true`, the same user token is forwarded on session create; `channels/eve.ts` lifts it into session auth for `search_tracks`.
5. Route walks the Eve stream until `finalize_show` emits the Show JSON.
6. Route streams NDJSON back to the browser: `session`, `status`, `seed` (surprise only), `show`, or `error`.

### Auth split

| Layer | Mechanism | Where |
|-------|-----------|-------|
| Browser ↔ Spotify | PKCE OAuth | `lib/spotify-auth.ts` |
| Browser ↔ `/api/show` | User access token header | `app/api/show/route.ts` |
| `/api/show` ↔ Eve | Vercel OIDC (prod) / loopback (dev) | `app/api/show/route.ts`, `agent/channels/eve.ts` |
| Agent ↔ Spotify search | Client Credentials | `agent/tools/search_tracks.ts` |
| Agent ↔ listener library | User token on session (exclude only) | `agent/channels/eve.ts` → `search_tracks.ts` |

Spotify OAuth lives entirely in the browser. The agent never holds a refresh token — only a forwarded access token on the session when exclusions are enabled.

## Show contract

Defined in `lib/show.ts` (player) and `agent/tools/finalize_show.ts` (agent). Keep both in sync — do not import across the boundary.

```typescript
Show = {
  title, theme, persona,
  slots: [{ position, trackUri, trackName, artist, intro }]
}
```

## Local dev notes

- Run from `dj-app/`: `npm run dev`
- Open **http://127.0.0.1:3000** — not `localhost` (PKCE verifier in localStorage)
- Env vars: see `dj-app/.env.example` and README.md
- WAF rate limits do not apply locally unless `firewallHostForDevelopment` is configured
