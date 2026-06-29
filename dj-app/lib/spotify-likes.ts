const API = "https://api.spotify.com/v1";

// Thrown when the token is valid but lacks user-library-modify — i.e. the user
// connected before the scope was added and must reconnect to re-consent.
export class LibraryModifyScopeError extends Error {
  constructor() {
    super("Spotify needs permission to save tracks. Reconnect to grant it.");
    this.name = "LibraryModifyScopeError";
  }
}

export function trackIdFromUri(uri: string): string | null {
  const prefix = "spotify:track:";
  return uri.startsWith(prefix) ? uri.slice(prefix.length) : null;
}

/** Whether a track is already in the listener's Liked Songs. Requires user-library-read. */
export async function isTrackSaved(uri: string, token: string): Promise<boolean> {
  const id = trackIdFromUri(uri);
  if (!id) return false;

  const res = await fetch(
    `${API}/me/tracks/contains?ids=${encodeURIComponent(id)}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return false;
  const [saved] = (await res.json()) as boolean[];
  return saved ?? false;
}

/** Save a track to Liked Songs. Requires user-library-modify. */
export async function saveTrackToLibrary(
  uri: string,
  token: string,
): Promise<void> {
  await modifyTrackInLibrary(uri, token, "PUT");
}

/** Remove a track from Liked Songs. Requires user-library-modify. */
export async function removeTrackFromLibrary(
  uri: string,
  token: string,
): Promise<void> {
  await modifyTrackInLibrary(uri, token, "DELETE");
}

async function modifyTrackInLibrary(
  uri: string,
  token: string,
  method: "PUT" | "DELETE",
): Promise<void> {
  const id = trackIdFromUri(uri);
  if (!id) throw new Error("Not a valid track URI.");

  const res = await fetch(`${API}/me/tracks?ids=${encodeURIComponent(id)}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 403) throw new LibraryModifyScopeError();
  if (!res.ok) {
    throw new Error(`Spotify API ${res.status}: ${await res.text()}`);
  }
}
