const API = "https://api.spotify.com/v1";

// Thrown when the token lacks user-library-read / user-top-read — i.e. the user
// connected before these scopes were added and must reconnect to re-consent.
export class LibraryScopeError extends Error {
  constructor() {
    super(
      "Spotify needs permission to read your library. Reconnect to grant it.",
    );
    this.name = "LibraryScopeError";
  }
}

// Build the set of track URIs to exclude from a show: the user's Liked Songs
// plus their top tracks across all three time ranges. Returns a de-duplicated
// array of spotify:track: URIs.
//
// Note: a large Liked Songs library paginates 50 at a time, so this can be a
// handful of seconds for big libraries — it runs once, up front, only when the
// "exclude what I know" toggle is on, so the wait is opt-in.
export async function fetchExclusions(token: string): Promise<string[]> {
  const auth = { authorization: `Bearer ${token}` };
  const uris = new Set<string>();

  // Liked Songs — follow the `next` cursor until exhausted.
  let next: string | null = `${API}/me/tracks?limit=50`;
  while (next) {
    const res = await fetch(next, { headers: auth });
    if (!res.ok) throw scopeOr(res);
    const page = (await res.json()) as {
      items: Array<{ track: { uri: string } | null }>;
      next: string | null;
    };
    for (const item of page.items) {
      if (item.track?.uri) uris.add(item.track.uri);
    }
    next = page.next;
  }

  // Top tracks — 50 per time range; the ranges overlap and the Set dedupes.
  for (const range of ["short_term", "medium_term", "long_term"] as const) {
    const res = await fetch(`${API}/me/top/tracks?limit=50&time_range=${range}`, {
      headers: auth,
    });
    if (!res.ok) throw scopeOr(res);
    const data = (await res.json()) as { items: Array<{ uri: string }> };
    for (const t of data.items) uris.add(t.uri);
  }

  return [...uris];
}

function scopeOr(res: Response): Error {
  if (res.status === 403) return new LibraryScopeError();
  return new Error(`Spotify library fetch failed: ${res.status}`);
}
