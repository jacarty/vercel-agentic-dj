import { defineTool } from "eve/tools";
import { z } from "zod";

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const SEARCH_URL = "https://api.spotify.com/v1/search";
const CONTAINS_URL = "https://api.spotify.com/v1/me/tracks/contains";
const TOP_TRACKS_URL = "https://api.spotify.com/v1/me/top/tracks";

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

// Read the listener's Spotify user token off the session's auth snapshot. The
// eve channel's auth walk lifted it from the create-session header into
// `attributes`; it rides the durable session here and never reaches the model.
// Prefer the initiator (pinned to session start, where /api/show supplied it)
// and fall back to the current caller. Absent => exclusion is simply off.
function userTokenFrom(ctx: {
  session: {
    auth: {
      initiator?: { attributes?: Record<string, unknown> } | null;
      current?: { attributes?: Record<string, unknown> } | null;
    };
  };
}): string | null {
  const raw =
    ctx.session.auth.initiator?.attributes?.spotifyUserToken ??
    ctx.session.auth.current?.attributes?.spotifyUserToken;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

// Best-effort, per-instance cache of a session's "top tracks" URI set. Unlike
// the Liked library (checked on demand because it can be huge), top tracks are
// a small bounded list, so fetching them once per warm instance is cheap; a
// cold start just re-fetches. Keyed by session id. Fail-open throughout.
const topCache = new Map<string, Set<string>>();

async function fetchTopTrackUris(
  sessionId: string,
  userToken: string,
): Promise<Set<string>> {
  const hit = topCache.get(sessionId);
  if (hit) return hit;

  const uris = new Set<string>();
  try {
    // Three ranges so "what I already know" spans recent and long-term taste.
    for (const range of ["short_term", "medium_term", "long_term"]) {
      const res = await fetch(
        `${TOP_TRACKS_URL}?${new URLSearchParams({ time_range: range, limit: "50" })}`,
        { headers: { authorization: `Bearer ${userToken}` } },
      );
      if (!res.ok) continue; // fail-open per range (e.g. 403 missing scope)
      const data = (await res.json()) as { items?: Array<{ uri?: string }> };
      for (const t of data.items ?? []) if (t.uri) uris.add(t.uri);
    }
  } catch {
    // fail-open: a partial or empty set just means fewer exclusions
  }

  topCache.set(sessionId, uris);
  return uris;
}

// Which of these candidate URIs the listener already knows — in their Liked
// Songs (checked on demand via /me/tracks/contains, batched to the 50-id limit)
// or their top tracks (a bounded set, fetched once per instance). Uses the user
// token lifted onto the session auth. Fail-open on every path (no token, missing
// scope, network error) so exclusion can never break crate-digging — at worst
// nothing is flagged. The library never travels; membership is checked on
// demand, so it scales to a library of any size.
async function fetchExcluded(
  sessionId: string,
  userToken: string,
  uris: string[],
): Promise<Set<string>> {
  const excluded = new Set<string>();
  if (uris.length === 0) return excluded;

  // Liked Songs — the large set, checked on demand for just these candidates.
  // spotify:track:<id> -> <id>, keeping a way back to the original URI.
  const idToUri = new Map<string, string>();
  for (const uri of uris) {
    const id = uri.split(":").pop();
    if (id) idToUri.set(id, uri);
  }
  const ids = [...idToUri.keys()];

  try {
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const res = await fetch(`${CONTAINS_URL}?ids=${batch.join(",")}`, {
        headers: { authorization: `Bearer ${userToken}` },
      });
      if (!res.ok) break; // e.g. 403 (scope) or 401 (expired) — fail open, still try top
      const flags = (await res.json()) as boolean[];
      batch.forEach((id, j) => {
        if (flags[j]) {
          const uri = idToUri.get(id);
          if (uri) excluded.add(uri);
        }
      });
    }
  } catch {
    // fail-open: fall through to top tracks
  }

  // Top tracks — bounded set, unioned in.
  try {
    const top = await fetchTopTrackUris(sessionId, userToken);
    for (const uri of uris) if (top.has(uri)) excluded.add(uri);
  } catch {
    // fail-open
  }

  return excluded;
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
    "Matches already in the listener's library (Liked Songs or top tracks) are flagged so you can avoid them.",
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

    // The fields of a Spotify track this tool reads.
    type SpotifyTrack = {
      uri: string;
      name: string;
      artists?: Array<{ name: string }>;
      album?: { name?: string };
      is_playable?: boolean;
      popularity?: number;
    };
    const data = (await res.json()) as {
      tracks?: { items: SpotifyTrack[] };
    };

    const found = (data.tracks?.items ?? []).map((t) => ({
      uri: t.uri,
      name: t.name,
      artist: (t.artists ?? []).map((a) => a.name).join(", "),
      album: t.album?.name ?? "",
      isPlayable: t.is_playable ?? true,
      popularity: t.popularity ?? 0,
    }));

    // Flag any candidates already in the listener's library (Liked Songs or top
    // tracks) so the DJ can pick around them. Only runs when a user token rode
    // in on the session (i.e. the listener opted in); otherwise nothing is
    // flagged. ctx.session.id keys the per-instance top-tracks cache.
    const userToken = userTokenFrom(ctx);
    const excluded = userToken
      ? await fetchExcluded(
          ctx.session.id,
          userToken,
          found.map((t) => t.uri),
        )
      : new Set<string>();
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