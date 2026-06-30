const API = "https://api.spotify.com/v1";
const CONTAINS_URL = `${API}/me/tracks/contains`;

type TrackSample = { name: string; artist: string };

export type TasteAnchor = TrackSample & { uri: string };

export type TasteSample = {
  artists: string[];
  /** Top tracks with URIs — searched by the agent and verified in-library before the run. */
  anchors: TasteAnchor[];
};

type SpotifyTrack = {
  uri: string;
  name: string;
  artists?: { name: string }[];
};

function toAnchor(track: SpotifyTrack): TasteAnchor {
  return {
    uri: track.uri,
    name: track.name,
    artist: track.artists?.[0]?.name ?? "Unknown artist",
  };
}

function uniqueAnchors(tracks: readonly SpotifyTrack[], limit: number): TasteAnchor[] {
  const seen = new Set<string>();
  const anchors: TasteAnchor[] = [];
  for (const track of tracks) {
    if (!track.uri || seen.has(track.uri)) continue;
    seen.add(track.uri);
    anchors.push(toAnchor(track));
    if (anchors.length >= limit) break;
  }
  return anchors;
}

function uniqueArtists(tracks: readonly TrackSample[], limit: number): string[] {
  const seen = new Set<string>();
  const artists: string[] = [];
  for (const t of tracks) {
    const key = t.artist.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    artists.push(t.artist);
    if (artists.length >= limit) break;
  }
  return artists;
}

async function fetchTopTracks(
  token: string,
  range: "short_term" | "medium_term" | "long_term",
  limit: number,
): Promise<SpotifyTrack[]> {
  const res = await fetch(
    `${API}/me/top/tracks?limit=${limit}&time_range=${range}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    throw new Error(`Spotify top tracks fetch failed: ${res.status}`);
  }
  const data = (await res.json()) as { items: SpotifyTrack[] };
  return data.items ?? [];
}

async function fetchLikedPage(
  token: string,
  limit: number,
): Promise<SpotifyTrack[]> {
  const res = await fetch(`${API}/me/tracks?limit=${limit}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Spotify liked songs fetch failed: ${res.status}`);
  }
  const data = (await res.json()) as {
    items: Array<{ track: SpotifyTrack | null }>;
  };
  return (data.items ?? [])
    .map((item) => item.track)
    .filter((t): t is SpotifyTrack => Boolean(t?.uri));
}

async function fetchTopTrackUriSet(token: string): Promise<Set<string>> {
  const uris = new Set<string>();
  for (const range of ["short_term", "medium_term", "long_term"] as const) {
    const tracks = await fetchTopTracks(token, range, 50);
    for (const t of tracks) uris.add(t.uri);
  }
  return uris;
}

/** Which anchor URIs are in Liked Songs or top tracks (same sources as search_tracks). */
export async function confirmLibraryUris(
  token: string,
  uris: readonly string[],
): Promise<Set<string>> {
  const inLibrary = new Set<string>();
  if (uris.length === 0) return inLibrary;

  const idToUri = new Map<string, string>();
  for (const uri of uris) {
    const id = uri.split(":").pop();
    if (id) idToUri.set(id, uri);
  }
  const ids = [...idToUri.keys()];

  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const res = await fetch(`${CONTAINS_URL}?ids=${batch.join(",")}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) break;
    const flags = (await res.json()) as boolean[];
    batch.forEach((id, j) => {
      if (flags[j]) {
        const uri = idToUri.get(id);
        if (uri) inLibrary.add(uri);
      }
    });
  }

  const top = await fetchTopTrackUriSet(token);
  for (const uri of uris) {
    if (top.has(uri)) inLibrary.add(uri);
  }

  return inLibrary;
}

/** Top tracks and liked songs used to ground the exclude-known eval brief. */
export async function fetchTasteSample(token: string): Promise<TasteSample> {
  const raw: SpotifyTrack[] = [];

  for (const range of ["short_term", "medium_term"] as const) {
    raw.push(...(await fetchTopTracks(token, range, 10)));
  }

  if (raw.length === 0) {
    raw.push(...(await fetchLikedPage(token, 20)));
  }

  if (raw.length === 0) {
    throw new Error(
      "No taste signal for exclude-known eval — add Liked Songs or listen history on Spotify",
    );
  }

  const anchors = uniqueAnchors(raw, 3);
  return {
    artists: uniqueArtists(anchors, 5),
    anchors,
  };
}

/**
 * Brief that requires search_tracks on library anchor tracks so exclusion flags fire,
 * then asks for a show built from different tracks in the same taste world.
 */
export function formatExcludeKnownBrief(
  sample: TasteSample,
  count: number,
): string {
  const artists = sample.artists.join(", ");
  const anchorList = sample.anchors
    .map((t) => `- ${t.name} by ${t.artist}`)
    .join("\n");

  return (
    `Build a radio show grounded in my taste — artists like ${artists}.\n\n` +
    `First, call search_tracks for each reference track below. Each one is already in my ` +
    `Spotify library and is off-limits for the final show:\n${anchorList}\n\n` +
    `Then programme exactly ${count} different tracks in the same sonic world. ` +
    `Do not use any reference track, anything flagged in search as already in my library, ` +
    `or another version of the same song.\n\n` +
    `Programme exactly ${count} tracks.`
  );
}
