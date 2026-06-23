import type { Show } from "@/lib/show";

const API = "https://api.spotify.com/v1";

// Thrown when the token is valid but lacks playlist-modify-private — i.e. the
// user connected before the scope was added and must reconnect to re-consent.
// The save button treats this specially, offering a reconnect instead of a
// generic error.
export class ScopeError extends Error {
  constructor() {
    super(
      "Spotify needs permission to create playlists. Reconnect to grant it.",
    );
    this.name = "ScopeError";
  }
}

/**
 * Create a private Spotify playlist from a show and add its tracks in running
 * order. Returns the playlist's web URL. Requires a token carrying
 * playlist-modify-private.
 */
export async function createPlaylist(
  show: Show,
  token: string,
): Promise<{ url: string }> {
  const auth = { authorization: `Bearer ${token}` };

  // 1. Resolve the current user's id — playlists are created under the user.
  const meRes = await fetch(`${API}/me`, { headers: auth });
  if (!meRes.ok) throw await apiError(meRes);
  const { id: userId } = (await meRes.json()) as { id: string };

  // 2. Create the empty private playlist.
  const createRes = await fetch(`${API}/users/${userId}/playlists`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      name: show.title,
      description: cleanDescription(`${show.theme} · built by Agentic DJ`),
      public: false,
    }),
  });
  if (!createRes.ok) throw await apiError(createRes);
  const playlist = (await createRes.json()) as {
    id: string;
    external_urls?: { spotify?: string };
  };

  // 3. Add the tracks in order. Spotify accepts up to 100 URIs per call; a show
  //    is ~8-10 tracks, but chunk defensively so this never silently truncates.
  const uris = [...show.slots]
    .sort((a, b) => a.position - b.position)
    .map((s) => s.trackUri);

  for (let i = 0; i < uris.length; i += 100) {
    const addRes = await fetch(`${API}/playlists/${playlist.id}/tracks`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ uris: uris.slice(i, i + 100) }),
    });
    if (!addRes.ok) throw await apiError(addRes);
  }

  return {
    url:
      playlist.external_urls?.spotify ??
      `https://open.spotify.com/playlist/${playlist.id}`,
  };
}

// A 403 on these calls means the token is valid but missing the playlist scope
// — the overwhelming cause here is a token minted before the scope was added.
async function apiError(res: Response): Promise<Error> {
  if (res.status === 403) return new ScopeError();
  return new Error(`Spotify API ${res.status}: ${await res.text()}`);
}

// Playlist descriptions are single-line and length-capped; collapse whitespace
// and trim so a multi-line theme doesn't get rejected or look broken.
function cleanDescription(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 300 ? `${oneLine.slice(0, 297)}…` : oneLine;
}
