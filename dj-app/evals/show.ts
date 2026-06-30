import { showSchema, type Show } from "../lib/show-schema";
import {
  excludedUrisFromSearchCalls,
  showUsesAnyUri,
} from "../lib/exclusion-eval";

export { showSchema as ShowSchema, type Show };
export { excludedUrisFromSearchCalls, showUsesAnyUri };

// Minimal shape of an eve eval tool call — enough to find finalize_show.
type ToolCall = { readonly name: string; readonly output: unknown };

export function spotifyUriCheckRequired(): boolean {
  return process.env.CI === "true" || process.env.EVAL_REQUIRE_SPOTIFY === "1";
}

// Pull the finished show off the finalize_show tool output of a turn, and
// re-validate it against the schema. Throws (failing the eval) if the agent
// never finalised or emitted something off-contract.
export function extractShow(toolCalls: readonly ToolCall[]): Show {
  const call = toolCalls.find((c) => c.name === "finalize_show");
  if (!call) {
    throw new Error("finalize_show was never called — no show was produced.");
  }
  const parsed = showSchema.safeParse(call.output);
  if (!parsed.success) {
    throw new Error(`finalize_show output is off-contract: ${parsed.error.message}`);
  }
  return parsed.data;
}

// Version/edition keywords that mark the *same* song under a different URI.
const VERSION_WORDS =
  "remaster(?:ed)?|re-?master|remix|live|mono|stereo|radio edit|edit|single version|album version|version|mix|acoustic|demo|deluxe|bonus|instrumental|reprise|re-?recorded|taylor's version";

function normaliseTitle(title: string): string {
  let t = title.toLowerCase();
  t = t.replace(new RegExp(`\\s*-\\s*(?:\\d{4}\\s*)?(?:${VERSION_WORDS}).*$`, "i"), "");
  t = t.replace(
    new RegExp(`\\s*[([][^)\\]]*\\b(?:${VERSION_WORDS}|feat\\.?|featuring|with)\\b[^)\\]]*[)\\]]`, "ig"),
    "",
  );
  t = t.replace(/\s*\bfeat(?:\.|uring)?\b.*$/i, "");
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

function normaliseArtist(artist: string): string {
  return artist
    .toLowerCase()
    .replace(/\s*\bfeat(?:\.|uring)?\b.*$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function versionLeakCount(show: Show): number {
  const seen = new Set<string>();
  let leaks = 0;
  for (const s of show.slots) {
    const key = `${normaliseArtist(s.artist)}::${normaliseTitle(s.trackName)}`;
    if (seen.has(key)) leaks++;
    else seen.add(key);
  }
  return leaks;
}

export function maxArtistRepeat(show: Show): number {
  const counts = new Map<string, number>();
  for (const s of show.slots) {
    const a = normaliseArtist(s.artist);
    counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  return Math.max(...counts.values());
}

export function slotsInOrder(show: Show): boolean {
  return show.slots.every((s, i) => s.position === i + 1);
}

export function summariseShow(show: Show): string {
  const list = show.slots
    .map((s) => `${s.position}. ${s.artist} — ${s.trackName}`)
    .join("\n");
  return `Title: ${show.title}\nTheme: ${show.theme}\nPersona: ${show.persona}\n\nTracklist:\n${list}`;
}

export function summariseShowForJudge(brief: string, show: Show): string {
  return `Request:\n${brief}\n\n${summariseShow(show)}`;
}

export function summariseIntros(show: Show): string {
  const list = show.slots
    .map((s) => `${s.position}. ${s.artist} — ${s.trackName}\n   "${s.intro}"`)
    .join("\n\n");
  return `Persona: ${show.persona}\n\n${list}`;
}

// Verify every URI resolves to a real Spotify track. Returns the count of
// unresolved URIs, or null when creds are missing or the API call fails.
export async function deadUriCount(show: Show): Promise<number | null> {
  const id = process.env.SPOTIFY_CLIENT_ID;
  const secret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!id || !secret) return null;

  const auth = Buffer.from(`${id}:${secret}`).toString("base64");
  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${auth}`,
    },
    body: "grant_type=client_credentials",
  });
  if (!tokenRes.ok) return null;
  const { access_token } = (await tokenRes.json()) as { access_token: string };

  const ids = show.slots.map((s) => s.trackUri.split(":")[2]).join(",");
  const res = await fetch(`https://api.spotify.com/v1/tracks?ids=${ids}`, {
    headers: { authorization: `Bearer ${access_token}` },
  });
  if (!res.ok) return null;

  const { tracks } = (await res.json()) as { tracks: (null | { id: string })[] };
  return tracks.filter((track) => track === null).length;
}

export function seedUriOccurrences(show: Show, seedUri: string): number {
  return show.slots.filter((s) => s.trackUri === seedUri).length;
}

// Gate helper: fail in CI when Spotify creds are required but unavailable.
export function assertSpotifyUriCheckAvailable(dead: number | null): void {
  if (dead === null && spotifyUriCheckRequired()) {
    throw new Error(
      "Spotify URI check required (CI or EVAL_REQUIRE_SPOTIFY=1) but SPOTIFY_CLIENT_ID/SECRET are missing or the API call failed",
    );
  }
}
