# Agentic Radio DJ

Brief an AI DJ and it programmes a themed radio show — ordered Spotify tracks with short DJ intros — played in your browser via the Web Playback SDK.

I built this as a mini-project to explore **[Eve](https://eve.dev)** and the **[Vercel AI Gateway](https://vercel.com/docs/ai-gateway)** — programming a themed radio show from a brief felt like a fun way to learn both in a single app.

**Repository:** [github.com/jacarty/vercel-agentic-dj](https://github.com/jacarty/vercel-agentic-dj)

The app lives in [`dj-app/`](dj-app/).

## Features

- **Try without connecting** — generate a themed show (tracklist + DJ intros) from a brief with no Spotify login
- **Natural-language brief** — describe a mood, genre, era, or occasion; the agent streams build progress (briefing, crate-digging, finalising) over NDJSON
- **Surprise me** — builds a show anchored on a random track from your Liked Songs
- **Exclude my library** — when enabled, the agent avoids tracks already in your Liked Songs and top tracks so the set feels like discovery
- **In-browser playback** — Spotify Web Playback SDK with device picker (requires Spotify Premium)
- **Save as playlist** — export the show as a private Spotify playlist
- **Like track** — save or remove the now-playing track from Liked Songs
- **Show persistence** — the last generated show is restored from `localStorage` on reload
- **Build resume** — dropped builds re-attach via the Eve session id stored in `sessionStorage`

## Prerequisites

- **Node.js 24.x**
- A [Spotify Developer](https://developer.spotify.com/dashboard) app with redirect URIs registered for dev and production
- **Spotify Premium** for in-browser playback
- While the Spotify app is in **Development mode**, only users allowlisted in the dashboard (≤25 accounts) can connect — there is no in-app allowlist

## Quick start

```bash
cd dj-app
npm install
cp .env.example .env.local   # fill in your Spotify credentials
npm run dev
```

Open **http://127.0.0.1:3000** — not `localhost`. PKCE stores the verifier in `localStorage`, and the app redirects `localhost` to `127.0.0.1` so the OAuth callback can read it.

## Environment variables

Create `dj-app/.env.local` from the example file:

| Variable | Purpose |
|----------|---------|
| `NEXT_PUBLIC_SPOTIFY_CLIENT_ID` | Browser PKCE OAuth |
| `SPOTIFY_CLIENT_ID` | Server Client Credentials (track search in the agent) |
| `SPOTIFY_CLIENT_SECRET` | Server Client Credentials |
| `EVE_SELF_ORIGIN` | Optional — override the Eve base URL (useful for local production builds) |

In production on Vercel, LLM traffic routes through **Vercel AI Gateway** via OIDC — no separate API key in the repo.

## Spotify dashboard setup

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Register redirect URIs (exact match required):
   - Dev: `http://127.0.0.1:3000/callback`
   - Prod: `https://<your-domain>/callback`
3. Add required OAuth scopes (requested automatically on login):
   - `streaming`, `user-read-email`, `user-read-private`
   - `user-modify-playback-state`, `user-read-playback-state`
   - `playlist-modify-private`, `user-library-read`, `user-library-modify`, `user-top-read`
4. In **User Management**, add tester accounts while in Development mode (max 25).

## Architecture

```mermaid
flowchart LR
  Browser -->|PKCE OAuth| Spotify
  Browser -->|POST brief + x-spotify-user-token| ShowAPI["/api/show"]
  ShowAPI -->|WAF dj-build| WAF[Vercel Firewall]
  ShowAPI -->|OIDC| Eve["Eve /eve/v1"]
  Eve --> Tools[search_tracks / finalize_show]
  Tools -->|Client Credentials| Spotify
  Eve -->|Show JSON| Browser
  Browser -->|Web Playback SDK| Spotify
```

The Eve agent is co-located with the Next.js app via `withEve` — one same-origin deployment, no separate agent host or CORS configuration.

**Agent workflow:** plan the energy arc → resolve tracks via `search_tracks` → write DJ patter → emit the show with `finalize_show`. Skills (`build_energy_arc`, `write_dj_patter`) and tools live under `dj-app/agent/`.

## Deployment

Deploy to [Vercel](https://vercel.com) with the **root directory** set to `dj-app`.

- Eve routes are served at `/eve/v1/*` on the same host as the player
- Configure Vercel Firewall rate-limit rules:
  - **`dj-build`** — keyed on Spotify user id (connected users)
  - **`dj-build-guest`** — keyed on client IP (guest builds without Spotify)
- Set an AI Gateway usage budget in the Vercel dashboard (recommended cost backstop)
- Register the production Spotify redirect URI before going live

WAF rate limits do not run locally unless you configure `firewallHostForDevelopment` — see [@vercel/firewall docs](https://vercel.com/docs/vercel-firewall).

## Scripts

From `dj-app/`:

| Command | Purpose |
|---------|---------|
| `npm run dev` | Start Next.js + Eve dev server |
| `npm run build` | Production build |
| `npm run start` | Start production server |
| `npm run lint` | ESLint |

There are no automated tests yet — validate with `npm run lint` and `npm run build` before deploying.

## Licence

MIT
