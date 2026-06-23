import { defineTool } from "eve/tools";
import { z } from "zod";

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const SEARCH_URL = "https://api.spotify.com/v1/search";

// Player base URL for the exclusion check (e.g. http://127.0.0.1:3000). When
// unset, the exclusion feature is simply off and every track is treated as
// allowed — so a standalone agent run needs no extra config.
const PLAYER_URL = process.env.PLAYER_URL;

// Best-effort in-process cache of the Spotify app token (Client Credentials).
// On Vercel Functions instances are ephemeral, so a cold start just re-mints.
let cached: { token: string; expiresAt: number } | null = null;

async function getAppToken(): Promise<string> {
  if (cached && Date.now() < cached.expiresAt) return cached.token;

  const id = process.env.SPOTIFY_CLIENT_ID;
  const secret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!id || !secret) {
    throw new Error(
      "Missing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET in .env.local",
    );
  }

  const basic = Buffer.from(`${id}:${secret}`).toString("base64");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    throw new Error(`Spotify token request failed: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as { access_token: string; expires_in: number };
  cached = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000, // refresh a minute early
  };
  return cached.token;
}

// Ask the player which of these URIs are in the listener's exclusion set.
// Keyed by the agent's session id, which the show route registered the set
// under at session start. Fail-open on every path (feature off, endpoint down,
// bad response) so exclusion can never break crate-digging — at worst nothing
// is flagged.
async function fetchExcluded(
  sessionId: string,
  uris: string[],
): Promise<Set<string>> {
  if (!PLAYER_URL || uris.length === 0) return new Set();
  try {
    const res = await fetch(`${PLAYER_URL}/api/exclusions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, uris }),
    });
    if (!res.ok) return new Set();
    const data = (await res.json()) as { excluded?: string[] };
    return new Set(data.excluded ?? []);
  } catch {
    return new Set();
  }
}

const trackSchema = z.object({
  uri: z.string(), // spotify:track:... — this is all the player needs to queue
  name: z.string(),
  artist: z.string(),
  album: z.string(),
  isPlayable: z.boolean(),
  excluded: z.boolean(), // in the listener's Liked Songs or top tracks
  popularity: z.number(),
});

export default defineTool({
  description:
    "Resolve a track the DJ has in mind to a real, playable Spotify track. " +
    "Pass a specific 'artist title' query; returns the top catalogue matches so you can pick the right one. " +
    "Matches already in the listener's library are flagged so you can avoid them.",
  inputSchema: z.object({
    query: z.string().min(1).describe("e.g. 'Portishead Glory Box'"),
    market: z
      .string()
      .length(2)
      .default("GB")
      .describe("ISO country code; controls availability and is_playable"),
    limit: z.number().int().min(1).max(10).default(5),
  }),
  outputSchema: z.object({ tracks: z.array(trackSchema) }),
  async execute({ query, market, limit }, ctx) {
    const token = await getAppToken();
    const url = `${SEARCH_URL}?${new URLSearchParams({
      q: query,
      type: "track",
      market,
      limit: String(limit),
    })}`;

    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Spotify search failed: ${res.status} ${await res.text()}`);
    }

    const data = (await res.json()) as {
      tracks?: { items: Array<Record<string, any>> };
    };

    const found = (data.tracks?.items ?? []).map((t) => ({
      uri: t.uri as string,
      name: t.name as string,
      artist: (t.artists ?? []).map((a: { name: string }) => a.name).join(", "),
      album: t.album?.name ?? "",
      isPlayable: t.is_playable ?? true,
      popularity: t.popularity ?? 0,
    }));

    // Flag any candidates already in the listener's library so the DJ can pick
    // around them. ctx.session.id is the key the show route stored the set under.
    const excluded = await fetchExcluded(
      ctx.session.id,
      found.map((t) => t.uri),
    );
    const tracks = found.map((t) => ({
      ...t,
      excluded: excluded.has(t.uri),
    }));

    return { tracks };
  },
  // Keep the model's view slim: a numbered shortlist, not the raw payload.
  toModelOutput(output) {
    if (output.tracks.length === 0) {
      return { type: "text", value: "No matches found." };
    }
    const lines = output.tracks.map((t, i) => {
      const flags =
        (t.isPlayable ? "" : " (not playable in market)") +
        (t.excluded ? " (already in the listener's library — avoid)" : "");
      return `${i + 1}. ${t.artist} — ${t.name}${flags} [${t.uri}]`;
    });
    return { type: "text", value: lines.join("\n") };
  },
});
