import type { Show } from "./show-schema";

type ToolCall = { readonly name: string; readonly output: unknown };

type SearchTracksOutput = {
  tracks?: Array<{ uri?: string; excluded?: boolean }>;
};

/** URIs flagged excluded in any search_tracks result during the run. */
export function excludedUrisFromSearchCalls(
  toolCalls: readonly ToolCall[],
): Set<string> {
  const uris = new Set<string>();
  for (const call of toolCalls) {
    if (call.name !== "search_tracks") continue;
    const out = call.output as SearchTracksOutput;
    for (const track of out.tracks ?? []) {
      if (track.excluded && track.uri) uris.add(track.uri);
    }
  }
  return uris;
}

export function showUsesAnyUri(show: Show, uris: ReadonlySet<string>): boolean {
  return show.slots.some((s) => uris.has(s.trackUri));
}
