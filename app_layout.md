vercel-agentic-dj/                # standard Vercel app; `vercel deploy` ships this dir
├── agent/                        # ← Eve discovers and compiles this
│   ├── agent.ts                  # model + runtime config (routes via AI Gateway)
│   ├── instructions.md           # required: the producer's always-on brief + output contract
│   ├── tools/                    # filename = tool name; Zod schema + execute, no registration
│   │   ├── search_tracks.ts      # resolve a candidate → a real Spotify URI
│   │   ├── get_user_taste.ts     # optional: user's top/saved tracks as a seed
│   │   └── finalize_show.ts      # validate + emit the Show JSON
│   ├── skills/                   # Markdown playbooks loaded on demand
│   │   ├── build_energy_arc.md   # how to sequence slots into a show
│   │   └── write_dj_patter.md    # the persona / voice guide
│   ├── connections/
│   │   └── spotify.ts            # OAuth brokered by Connect; agent never holds the token
│   └── channels/
│       └── http.ts               # the player talks to the agent here
├── app/                          # the Next.js player (browser + Web Playback SDK)
└── package.json