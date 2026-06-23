// Dev-only in-memory store mapping an agent session id to the set of track URIs
// the user wants excluded (their Liked Songs + top tracks). The show route
// writes it at session start; the agent's search_tracks tool reads it through
// the /api/exclusions check endpoint; the show route drops it when the session
// ends.
//
// Pinned to globalThis so Next's dev HMR and the two route segments that touch
// it (/api/show and /api/exclusions) share one instance rather than each
// getting its own module copy. This is a single-process DEV convenience only —
// on serverless it won't survive across function instances, so production would
// key this off Vercel KV / Redis instead.

const store: Map<string, Set<string>> = ((
  globalThis as typeof globalThis & {
    __exclusionStore?: Map<string, Set<string>>;
  }
).__exclusionStore ??= new Map());

export function setExclusions(sessionId: string, uris: string[]): void {
  store.set(sessionId, new Set(uris));
}

/** The subset of `uris` that are in this session's exclusion set. */
export function getExcludedSubset(sessionId: string, uris: string[]): string[] {
  const set = store.get(sessionId);
  if (!set) return []; // fail-open: no set registered → nothing excluded
  return uris.filter((u) => set.has(u));
}

export function clearExclusions(sessionId: string): void {
  store.delete(sessionId);
}
