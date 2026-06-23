import { getExcludedSubset } from "@/lib/exclusion-store";

export const runtime = "nodejs";

// Called by the agent's search_tracks tool during crate-digging. Given the
// agent's session id and a batch of candidate track URIs, return the subset
// that are in the user's exclusion set (Liked Songs + top tracks).
//
// Fail-open everywhere: an unknown session, malformed body, or empty input all
// yield an empty list. Exclusion can only ever *remove* options when a set is
// genuinely registered for the session — it never blocks a build.
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { sessionId?: unknown; uris?: unknown };

    const sessionId =
      typeof body.sessionId === "string" ? body.sessionId : null;
    const uris = Array.isArray(body.uris)
      ? body.uris.filter((u): u is string => typeof u === "string")
      : [];

    if (!sessionId || uris.length === 0) {
      return Response.json({ excluded: [] });
    }
    return Response.json({ excluded: getExcludedSubset(sessionId, uris) });
  } catch {
    return Response.json({ excluded: [] });
  }
}
