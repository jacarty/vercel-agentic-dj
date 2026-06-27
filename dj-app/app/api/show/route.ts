import type { Show } from "@/lib/show";
import { getVercelOidcToken } from "@vercel/oidc";

// Runs server-side. eve is mounted in this same Next.js app via withEve, so the
// agent is reachable on this deployment's own origin — no separate agent host,
// no CORS, and no agent URL exposed to the browser. In development the call
// lands on loopback, which eve's localDev() channel admits; in production this
// route authenticates the hop with its own Vercel OIDC token (see runBuild and
// agent/channels). Node runtime: we read the response body as a stream.
export const runtime = "nodejs";

// Header carrying the listener's Spotify user token. It's required on every
// build — the gate verifies it against Spotify's /me, and only the five
// allowlisted users can hold a valid one — and, when the listener opted into
// excluding their Liked Songs & top tracks, it's also forwarded to eve's
// create-session call, where the channel's auth walk lifts it into the session
// auth for search_tracks to read. Never logged.
const USER_TOKEN_HEADER = "x-spotify-user-token";

const SPOTIFY_ME_URL = "https://api.spotify.com/v1/me";

// A show is several model steps plus a Spotify search per track, so give the
// agent room. This budget covers the POST and the whole stream read.
const TIMEOUT_MS = 120_000;

// Wire protocol from this route to the browser — NDJSON, one object per line:
//   { type: "status", phase }   a human-readable build phase for the feed
//   { type: "show",   show }     the finished show; always the last line on success
//   { type: "error",  message } a terminal failure; always the last line on failure
// Once the first byte is flushed the HTTP status is pinned at 200, so every
// post-stream failure is reported in-band as an `error` line, not a status code.
// The pre-stream input and auth checks below still use real 4xx codes.
type WireLine =
  | { type: "status"; phase: string }
  | { type: "show"; show: Show }
  | { type: "error"; message: string };

// Same-origin base for this deployment's mounted eve routes. An explicit
// EVE_SELF_ORIGIN wins (useful for local production builds and non-Vercel
// hosts); otherwise derive it from the forwarded host, falling back to the
// request URL.
function selfOrigin(req: Request): string {
  const override = process.env.EVE_SELF_ORIGIN;
  if (override) return override.replace(/\/$/, "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (host) {
    const proto =
      req.headers.get("x-forwarded-proto") ??
      (host.startsWith("127.0.0.1") || host.startsWith("localhost")
        ? "http"
        : "https");
    return `${proto}://${host}`;
  }
  return new URL(req.url).origin;
}

// Gate the build. Only the five dashboard-allowlisted Spotify users can hold a
// valid token, so a successful /me means an allowed caller. This protects the
// expensive agent run from drive-by abuse; the eve routes themselves are
// separately locked to this server's Vercel OIDC identity. Fail-closed: any
// error is treated as "not allowed".
async function verifySpotifyUser(token: string): Promise<boolean> {
  try {
    const res = await fetch(SPOTIFY_ME_URL, {
      headers: { authorization: `Bearer ${token}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  let brief: string;
  let excludeKnown = false;
  try {
    const body = (await req.json()) as {
      brief?: unknown;
      excludeKnown?: unknown;
    };
    if (typeof body.brief !== "string" || body.brief.trim() === "") {
      return Response.json(
        { error: "Provide a non-empty 'brief'." },
        { status: 400 },
      );
    }
    brief = body.brief.trim();
    excludeKnown = body.excludeKnown === true;
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  // Gate: a valid Spotify user token is required to build, and only allowlisted
  // users can hold one. Pre-stream, so these use real status codes.
  const userToken = req.headers.get(USER_TOKEN_HEADER);
  if (!userToken) {
    return Response.json(
      { error: "Connect Spotify to build a show." },
      { status: 401 },
    );
  }
  if (!(await verifySpotifyUser(userToken))) {
    return Response.json(
      { error: "Your Spotify session has expired — reconnect and try again." },
      { status: 401 },
    );
  }

  // Where this route reaches the mounted eve runtime — same origin as the
  // incoming request, so it follows the deployment wherever it runs.
  const agentBase = selfOrigin(req);

  // This server's own Vercel OIDC token authenticates the internal hop to the
  // eve routes (eve's vercelOidc() accepts same-project tokens). Null in local
  // dev, where eve admits the loopback call via localDev() instead. Must be read
  // inside the handler — the token only lives on the request context.
  const oidcToken = await getVercelOidcToken().catch(() => null);

  // Forward the Spotify token to eve only when the listener opted into
  // exclusion; the gate above used it regardless.
  const spotifyToken = excludeKnown ? userToken : null;

  const encoder = new TextEncoder();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const emit = (line: WireLine) =>
        ctrl.enqueue(encoder.encode(JSON.stringify(line) + "\n"));
      try {
        await runBuild(
          brief,
          { oidcToken, spotifyToken },
          agentBase,
          controller.signal,
          emit,
        );
      } catch (err) {
        const message = controller.signal.aborted
          ? "The build timed out before the show was ready."
          : err instanceof Error
            ? err.message
            : String(err);
        emit({ type: "error", message });
      } finally {
        clearTimeout(timeout);
        ctrl.close();
      }
    },
    cancel() {
      // Browser navigated away or aborted; stop reading from the agent.
      clearTimeout(timeout);
      controller.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// Credentials for the internal hop to the eve routes: this deployment's OIDC
// token (the channel's auth walk), plus the listener's Spotify token when
// exclusion is on (lifted into session auth for search_tracks).
type HopAuth = { oidcToken: string | null; spotifyToken: string | null };

async function runBuild(
  brief: string,
  auth: HopAuth,
  agentBase: string,
  signal: AbortSignal,
  emit: (line: WireLine) => void,
): Promise<void> {
  // Authenticate the internal hop with this deployment's Vercel OIDC token,
  // applied to both the create-session call and the stream attach. Omitted in
  // local dev, where eve admits the loopback call via localDev().
  const authHeaders: Record<string, string> = auth.oidcToken
    ? { authorization: `Bearer ${auth.oidcToken}` }
    : {};

  // 1. Start a durable session with the brief as the user message. When the
  //    listener opted in, the Spotify user token rides as a header; the eve
  //    channel's auth walk lifts it into the session's auth attributes, where
  //    search_tracks reads it to check Liked Songs / top tracks on demand.
  const startRes = await fetch(`${agentBase}/eve/v1/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...authHeaders,
      ...(auth.spotifyToken ? { [USER_TOKEN_HEADER]: auth.spotifyToken } : {}),
    },
    body: JSON.stringify({ message: brief }),
    signal,
  });
  if (!startRes.ok) {
    throw new Error(
      `Agent session start failed: ${startRes.status} ${await startRes.text()}`,
    );
  }
  const { sessionId } = (await startRes.json()) as { sessionId?: string };
  if (!sessionId) throw new Error("Agent did not return a sessionId.");

  // 2. Attach to that session's NDJSON event stream.
  const streamRes = await fetch(
    `${agentBase}/eve/v1/session/${sessionId}/stream`,
    { headers: { accept: "application/x-ndjson", ...authHeaders }, signal },
  );
  if (!streamRes.ok || !streamRes.body) {
    throw new Error(
      `Agent stream failed: ${streamRes.status} ${await streamRes.text()}`,
    );
  }

  // 3. Walk the stream. Translate each event into a generic build phase for the
  //    feed, dedupe consecutive identical phases (so N track searches collapse
  //    into one "Crate-digging…" line), and finish on a *completed*
  //    finalize_show result.
  //
  //    A failed finalize_show attempt does NOT end the walk: eve hands the tool
  //    error back to the model, which can re-pick and call finalize_show again.
  //    We remember the last failure reason and only report it if the turn
  //    actually ends without a successful finalisation.
  let lastPhase: string | null = null;
  let lastFinalizeError: string | null = null;

  for await (const event of readNdjson(streamRes.body)) {
    const show = showFromEvent(event);
    if (show) {
      emit({ type: "show", show });
      return;
    }

    if (isFailedFinalize(event)) {
      lastFinalizeError = errorText(event) ?? lastFinalizeError;
    }

    const phase = phaseFromEvent(event);
    if (phase && phase !== lastPhase) {
      emit({ type: "status", phase });
      lastPhase = phase;
    }

    // A hard failure ends the run — surface the agent's own error text.
    if (
      event.type === "turn.failed" ||
      event.type === "session.failed" ||
      event.type === "step.failed"
    ) {
      const detail = errorText(event) ?? lastFinalizeError;
      throw new Error(
        detail
          ? `The DJ hit a problem: ${detail}`
          : "The DJ hit a problem and the run ended.",
      );
    }
    // The turn ended cleanly but no show was emitted — if a finalize_show
    // attempt failed along the way, that's almost always why.
    if (
      event.type === "turn.completed" ||
      event.type === "session.waiting" ||
      event.type === "session.completed"
    ) {
      throw new Error(
        lastFinalizeError
          ? `The DJ couldn't finalise the show: ${lastFinalizeError}`
          : "The agent finished the turn without finalising a show.",
      );
    }
  }

  throw new Error(
    lastFinalizeError
      ? `The stream ended before the show was ready: ${lastFinalizeError}`
      : "The stream ended before the show was ready.",
  );
}

// Map an eve event to a generic, never-wrong build phase, or null to ignore it.
// Keyed only off fields verified present on the event: `type` and, for tool
// results, `data.result.toolName`. Both skills collapse to one neutral phase
// because the skill *name* lives on the load_skill input, not its result —
// see the note in the chat if you want a distinct "Writing the intros…" phase.
function phaseFromEvent(event: EveEvent): string | null {
  switch (event.type) {
    case "turn.started":
      return "Briefing the DJ…";
    case "action.result": {
      switch (event.data?.result?.toolName) {
        case "load_skill":
          return "Consulting the playbook…";
        case "search_tracks":
          return "Crate-digging…";
        // finalize_show is handled by showFromEvent, not here.
        default:
          return null;
      }
    }
    // The DJ writes the nine intros while assembling the finalize_show call —
    // a long stretch that emits no tool result. We can't see it directly, but
    // the moment finalize_show is *requested* the composition is done and the
    // show is being finalised, so we surface that as the closing phase. Reading
    // actions.requested is the one event beyond action.result we agreed to use.
    case "actions.requested":
      return requestsFinalize(event) ? "Finalising the show…" : null;
    default:
      return null;
  }
}

// Defensive check: does this actions.requested event reference finalize_show?
// The event's payload shape isn't documented, so we scan the array fields it
// plausibly carries and match on a tool name. If none match (shape differs from
// our guess), we return false and simply emit no phase — never a wrong line.
function requestsFinalize(event: EveEvent): boolean {
  const d = event.data;
  if (!d) return false;
  for (const arr of [d.actions, d.toolCalls, d.requests]) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if ((item?.toolName ?? item?.name) === "finalize_show") return true;
    }
  }
  return false;
}

// Pull the Show off a *completed* finalize_show tool result; null otherwise.
// A failed attempt returns null here and is handled by the walk, so the model
// gets a chance to retry. finalize_show slims the model's view via
// toModelOutput, but the full validated object still rides on action.result.
function showFromEvent(event: EveEvent): Show | null {
  if (event.type !== "action.result") return null;

  const result = event.data?.result;
  if (
    !result ||
    result.kind !== "tool-result" ||
    result.toolName !== "finalize_show"
  ) {
    return null;
  }

  if (event.data?.status !== "completed") return null;

  // The tool's outputSchema already validated this on the agent side.
  return result.output as Show;
}

// True for a finalize_show action.result that did not complete successfully.
function isFailedFinalize(event: EveEvent): boolean {
  return (
    event.type === "action.result" &&
    event.data?.result?.toolName === "finalize_show" &&
    event.data?.status !== "completed"
  );
}

// Best human-readable error text from a failure-ish event, checking the spots
// eve might carry it (`{ code, message, details }` on turn/step failures; an
// error on the tool result for a rejected tool call). Returns null if none of
// the known fields are populated, so callers can fall back to a generic line.
function errorText(event: EveEvent): string | null {
  const d = event.data;
  if (!d) return null;

  const fromErr = (e: string | { message?: string } | undefined) =>
    typeof e === "string" ? e : e?.message;

  const candidates = [
    d.message,
    fromErr(d.error),
    fromErr(d.result?.error),
    d.code,
  ];
  const found = candidates.find(
    (c): c is string => typeof c === "string" && c.trim() !== "",
  );
  return found ?? null;
}

// Minimal NDJSON reader: decode the byte stream, split on newlines, and yield
// one parsed JSON object per complete line. Partial lines are buffered across
// chunk boundaries; a trailing unterminated line is flushed at the end.
async function* readNdjson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<EveEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as EveEvent;
      }
    }
    const tail = buffer.trim();
    if (tail) yield JSON.parse(tail) as EveEvent;
  } finally {
    reader.releaseLock();
  }
}

// Just the slice of eve's event shape this route reads. The full discriminated
// union lives in eve/client (HandleMessageStreamEvent); we deliberately keep a
// minimal local slice rather than importing it, so this wire-translation stays
// decoupled from eve's internal event types.
type EveEvent = {
  type: string;
  data?: {
    status?: string;
    code?: string;
    message?: string;
    error?: string | { message?: string };
    result?: {
      kind?: string;
      toolName?: string;
      output?: unknown;
      error?: string | { message?: string };
    };
    // Possible carriers of requested tool calls on actions.requested. The exact
    // field isn't documented, so requestsFinalize scans all three defensively.
    actions?: Array<{ toolName?: string; name?: string }>;
    toolCalls?: Array<{ toolName?: string; name?: string }>;
    requests?: Array<{ toolName?: string; name?: string }>;
  };
};