import type { Show } from "@/lib/show";
import {
  classifyBrief,
} from "@/lib/brief-classifier";
import { CLASSIFIER_REJECT_MESSAGE } from "@/lib/show-messages";
import { logBuildEvent } from "@/lib/build-log";
import {
  EmptyLibraryError,
  LibraryScopeError,
  pickRandomLikedTrack,
} from "@/lib/spotify-library";
import { getVercelOidcToken } from "@vercel/oidc";
import { checkRateLimit } from "@vercel/firewall";
import { createHash } from "node:crypto";

// Runs server-side. eve is mounted in this same Next.js app via withEve, so the
// agent is reachable on this deployment's own origin — no separate agent host,
// no CORS, and no agent URL exposed to the browser. In development the call
// lands on loopback, which eve's localDev() channel admits; in production this
// route authenticates the hop with its own Vercel OIDC token (see runBuild and
// agent/channels). Node runtime: we read the response body as a stream.
export const runtime = "nodejs";

// The build holds this function open for the whole stream walk (TIMEOUT_MS
// below). The platform default can be shorter than that, so pin a ceiling that
// covers the budget with headroom. 300s is the Hobby maximum with Fluid Compute;
// the route's own abort scales with track count (see buildTimeoutMs) and fires
// before this platform margin.
export const maxDuration = 300;

// Header carrying the listener's Spotify user token when connected. Required
// for surprise, resume, and exclude-known builds. Optional for a fresh guest
// brief — guests can generate a show without OAuth. When the listener opted
// into excluding their Liked Songs & top tracks, the token is forwarded to
// eve's create-session call. Never logged.
const USER_TOKEN_HEADER = "x-spotify-user-token";

const SPOTIFY_ME_URL = "https://api.spotify.com/v1/me";

// Rate limit IDs — must match Vercel Firewall rule names in the dashboard.
const RATE_LIMIT_ID = "dj-build";
const GUEST_RATE_LIMIT_ID = "dj-build-guest";

const OFF_TOPIC_STREAM_MESSAGE =
  "This app only builds themed Spotify shows. Describe a mood, genre, occasion, or vibe.";

// Per-build abort budget — scales with track count (each slot is a search + LLM
// step). Platform maxDuration is 300s; stay under that with headroom.
const TIMEOUT_BASE_MS = 45_000;
const TIMEOUT_PER_TRACK_MS = 11_000;
const TIMEOUT_MAX_MS = 280_000;

function buildTimeoutMs(trackCount: number): number {
  return Math.min(
    TIMEOUT_MAX_MS,
    TIMEOUT_BASE_MS + trackCount * TIMEOUT_PER_TRACK_MS,
  );
}

function trackCountForMode(mode: BuildMode): number {
  if (mode.kind === "fresh" || mode.kind === "surprise") return mode.count;
  return 9;
}

const MIN_TRACK_COUNT = 4;
const MAX_TRACK_COUNT = 20;

// Wire protocol from this route to the browser — NDJSON, one object per line:
//   { type: "session", sessionId } the durable eve session id; emitted first so
//                                  the browser can re-attach if the stream drops
//   { type: "status", phase }      a human-readable build phase for the feed
//   { type: "seed", name, artist } surprise-me only: the Liked Song anchor
//   { type: "show",   show }       the finished show; always the last line on success
//   { type: "error",  message }    a terminal failure; always the last line on failure
// Once the first byte is flushed the HTTP status is pinned at 200, so every
// post-stream failure is reported in-band as an `error` line, not a status code.
// The pre-stream input and auth checks below still use real 4xx codes.
type WireLine =
  | { type: "session"; sessionId: string }
  | { type: "status"; phase: string }
  | { type: "seed"; name: string; artist: string }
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

// Resolve the caller's stable Spotify user id via /me. In Development mode
// only dashboard-allowlisted users can OAuth; there is no in-app allowlist.
// Fail-closed: any error resolves to null.
async function resolveSpotifyUserId(token: string): Promise<string | null> {
  try {
    const res = await fetch(SPOTIFY_ME_URL, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const me = (await res.json()) as { id?: unknown };
    return typeof me.id === "string" && me.id !== "" ? me.id : null;
  } catch {
    return null;
  }
}

type Caller =
  | { actor: "guest"; gatewayUser: string; rateLimitKey: string }
  | {
      actor: "spotify";
      userId: string;
      userToken: string;
      gatewayUser: string;
    };

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip") ?? "unknown";
}

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

async function isRateLimited(
  req: Request,
  rateLimitId: string,
  rateLimitKey: string,
): Promise<boolean> {
  try {
    const { rateLimited } = await checkRateLimit(rateLimitId, {
      request: req,
      rateLimitKey,
    });
    return rateLimited;
  } catch {
    return false;
  }
}

// Three ways to drive this route: a brief, a surprise-me seed from Liked Songs,
// or re-attach to an existing session whose stream the browser dropped.
type BuildMode =
  | { kind: "fresh"; brief: string; excludeKnown: boolean; count: number }
  | { kind: "surprise"; count: number; excludeKnown: boolean }
  | { kind: "resume"; sessionId: string };

function parseTrackCount(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  if (n < MIN_TRACK_COUNT || n > MAX_TRACK_COUNT) return null;
  return n;
}

function surpriseBrief(
  seed: { uri: string; name: string; artist: string },
  count: number,
): string {
  return (
    `Surprise-me show seeded from the listener's Liked Songs.\n\n` +
    `Seed track (must appear exactly once, using this URI): "${seed.name}" by ${seed.artist} (${seed.uri})\n\n` +
    `Programme exactly ${count} tracks. Place the seed where it best serves the energy ` +
    `arc — it does not have to open the show. Build a cohesive themed set around it: ` +
    `same vibe, scene, era, or emotional shape. Slots that are not the seed should ` +
    `feel like discovery — avoid tracks flagged as already in the listener's library. ` +
    `Do not substitute remixes/alternate versions of the seed.`
  );
}

export async function POST(req: Request) {
  let mode: BuildMode;
  try {
    const body = (await req.json()) as {
      brief?: unknown;
      excludeKnown?: unknown;
      surpriseMe?: unknown;
      count?: unknown;
      resumeSessionId?: unknown;
    };
    if (
      typeof body.resumeSessionId === "string" &&
      body.resumeSessionId.trim() !== ""
    ) {
      mode = { kind: "resume", sessionId: body.resumeSessionId.trim() };
    } else if (body.surpriseMe === true) {
      const count = parseTrackCount(body.count);
      if (count === null) {
        return Response.json(
          {
            error: `Provide a track count between ${MIN_TRACK_COUNT} and ${MAX_TRACK_COUNT}.`,
          },
          { status: 400 },
        );
      }
      mode = { kind: "surprise", count, excludeKnown: body.excludeKnown === true };
    } else if (typeof body.brief === "string" && body.brief.trim() !== "") {
      const count = parseTrackCount(body.count) ?? 9;
      mode = {
        kind: "fresh",
        brief: body.brief.trim(),
        excludeKnown: body.excludeKnown === true,
        count,
      };
    } else {
      return Response.json(
        { error: "Provide a non-empty 'brief'." },
        { status: 400 },
      );
    }
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  // Auth: connected users send a Spotify token; guests may build a fresh brief
  // without one. Surprise, resume, and exclude-known require connect.
  const userToken = req.headers.get(USER_TOKEN_HEADER);
  let caller: Caller;

  if (mode.kind === "surprise" || mode.kind === "resume") {
    if (!userToken) {
      if (mode.kind === "resume") {
        // Guest stream re-attach — session id is an unguessable Eve id.
        const ip = clientIp(req);
        caller = {
          actor: "guest",
          gatewayUser: `guest:${hashIp(ip)}`,
          rateLimitKey: ip,
        };
      } else {
        return Response.json(
          { error: "Connect Spotify for this option." },
          { status: 401 },
        );
      }
    } else {
      const userId = await resolveSpotifyUserId(userToken);
      if (!userId) {
        return Response.json(
          {
            error:
              "Your Spotify session has expired — reconnect and try again.",
          },
          { status: 401 },
        );
      }
      caller = {
        actor: "spotify",
        userId,
        userToken,
        gatewayUser: `spotify:${userId}`,
      };
    }
  } else if (userToken) {
    const userId = await resolveSpotifyUserId(userToken);
    if (!userId) {
      return Response.json(
        { error: "Your Spotify session has expired — reconnect and try again." },
        { status: 401 },
      );
    }
    caller = {
      actor: "spotify",
      userId,
      userToken,
      gatewayUser: `spotify:${userId}`,
    };
  } else {
    if (mode.excludeKnown) {
      return Response.json(
        { error: "Connect Spotify to exclude tracks from your library." },
        { status: 401 },
      );
    }
    const ip = clientIp(req);
    caller = {
      actor: "guest",
      gatewayUser: `guest:${hashIp(ip)}`,
      rateLimitKey: ip,
    };
  }

  // Classify fresh briefs before the expensive Eve path.
  if (mode.kind === "fresh") {
    const verdict = await classifyBrief(mode.brief, caller.gatewayUser);
    if (verdict === "reject") {
      logBuildEvent({
        event: "build_rejected",
        outcome: "classifier_off_topic",
        actor: caller.actor,
        userId: caller.actor === "spotify" ? caller.userId : undefined,
        brief: mode.brief,
      });
      return Response.json({ error: CLASSIFIER_REJECT_MESSAGE }, { status: 422 });
    }
  }

  // Rate-limit fresh builds. Resumes are never charged.
  if (mode.kind === "fresh" || mode.kind === "surprise") {
    const rateLimitKey =
      caller.actor === "guest" ? caller.rateLimitKey : caller.userId;
    const rateLimitId =
      caller.actor === "guest" ? GUEST_RATE_LIMIT_ID : RATE_LIMIT_ID;
    if (await isRateLimited(req, rateLimitId, rateLimitKey)) {
      logBuildEvent({
        event: "build_rejected",
        outcome: "rate_limit",
        actor: caller.actor,
        userId: caller.actor === "spotify" ? caller.userId : undefined,
        brief: mode.kind === "fresh" ? mode.brief : undefined,
      });
      return Response.json(
        {
          error:
            "You've reached the build limit for now — give it a little while and try again.",
        },
        { status: 429 },
      );
    }
  }

  const spotifyTokenForHop =
    caller.actor === "spotify" &&
    mode.kind !== "resume" &&
    (mode.kind === "fresh" || mode.kind === "surprise") &&
    mode.excludeKnown
      ? caller.userToken
      : null;

  const buildContext = {
    actor: caller.actor,
    userId: caller.actor === "spotify" ? caller.userId : undefined,
    brief: mode.kind === "fresh" ? mode.brief : undefined,
  };

  // Where this route reaches the mounted eve runtime — same origin as the
  // incoming request, so it follows the deployment wherever it runs.
  const agentBase = selfOrigin(req);

  // This server's own Vercel OIDC token authenticates the internal hop to the
  // eve routes (eve's vercelOidc() accepts same-project tokens). Null in local
  // dev, where eve admits the loopback call via localDev() instead. Must be read
  // inside the handler — the token only lives on the request context.
  const oidcToken = await getVercelOidcToken().catch(() => null);

  const encoder = new TextEncoder();
  const controller = new AbortController();
  const timeoutMs = buildTimeoutMs(trackCountForMode(mode));
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const emit = (line: WireLine) =>
        ctrl.enqueue(encoder.encode(JSON.stringify(line) + "\n"));
      try {
        if (mode.kind === "resume") {
          await runResume(
            mode.sessionId,
            oidcToken,
            agentBase,
            controller.signal,
            emit,
            buildContext,
          );
        } else if (mode.kind === "surprise") {
          if (caller.actor !== "spotify") {
            throw new Error("Connect Spotify for Surprise me.");
          }
          emit({ type: "status", phase: "Picking a seed from your library…" });
          const seed = await pickRandomLikedTrack(caller.userToken);
          emit({ type: "seed", name: seed.name, artist: seed.artist });
          const brief = surpriseBrief(seed, mode.count);
          await runBuild(
            brief,
            { oidcToken, spotifyToken: spotifyTokenForHop },
            agentBase,
            controller.signal,
            emit,
            buildContext,
          );
        } else {
          await runBuild(
            mode.brief,
            { oidcToken, spotifyToken: spotifyTokenForHop },
            agentBase,
            controller.signal,
            emit,
            buildContext,
          );
        }
      } catch (err) {
        let message: string;
        let outcome: "no_tools" | "no_finalize" | "stream_error" = "stream_error";
        if (controller.signal.aborted) {
          const n = trackCountForMode(mode);
          message =
            n > 12
              ? `The build timed out before the show was ready — try fewer tracks (you asked for ${n}).`
              : "The build timed out before the show was ready — try again.";
        } else if (err instanceof LibraryScopeError) {
          message =
            "Reconnect Spotify to grant library access for Surprise me.";
        } else if (err instanceof EmptyLibraryError) {
          message = err.message;
        } else if (err instanceof Error) {
          message = err.message;
          if (message === OFF_TOPIC_STREAM_MESSAGE) outcome = "no_tools";
          else if (message.includes("couldn't finalise")) outcome = "no_finalize";
        } else {
          message = String(err);
        }
        logBuildEvent({
          event: "build_failed",
          outcome,
          actor: buildContext.actor,
          userId: buildContext.userId,
          brief: buildContext.brief,
        });
        emit({ type: "error", message });
      } finally {
        clearTimeout(timeout);
        ctrl.close();
      }
    },
    cancel() {
      // Browser navigated away or aborted; stop reading from the agent. The eve
      // session keeps running durably, so the browser can re-attach via resume.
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

type BuildContext = {
  actor: "guest" | "spotify";
  userId?: string;
  brief?: string;
};

const TRACKED_TOOLS = new Set([
  "search_tracks",
  "load_skill",
  "finalize_show",
]);

// OIDC bearer for the internal hop, applied to every eve call. Omitted in local
// dev, where eve admits the loopback call via localDev().
function oidcHeaders(oidcToken: string | null): Record<string, string> {
  return oidcToken ? { authorization: `Bearer ${oidcToken}` } : {};
}

async function runBuild(
  brief: string,
  auth: HopAuth,
  agentBase: string,
  signal: AbortSignal,
  emit: (line: WireLine) => void,
  ctx: BuildContext,
): Promise<void> {
  // 1. Start a durable session with the brief as the user message. When the
  //    listener opted in, the Spotify user token rides as a header; the eve
  //    channel's auth walk lifts it into the session's auth attributes, where
  //    search_tracks reads it to check Liked Songs / top tracks on demand.
  const startRes = await fetch(`${agentBase}/eve/v1/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...oidcHeaders(auth.oidcToken),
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

  // Surface the session id before any phase, so a browser whose stream drops
  // can re-attach to this exact build instead of starting a new one.
  emit({ type: "session", sessionId });

  // 2 + 3. Attach to the session's event stream from the start and walk it.
  await attachAndWalk(
    `${agentBase}/eve/v1/session/${sessionId}/stream`,
    oidcHeaders(auth.oidcToken),
    signal,
    emit,
    ctx,
  );

  logBuildEvent({
    event: "build_succeeded",
    outcome: "success",
    actor: ctx.actor,
    userId: ctx.userId,
    brief: ctx.brief,
  });
}

async function runResume(
  sessionId: string,
  oidcToken: string | null,
  agentBase: string,
  signal: AbortSignal,
  emit: (line: WireLine) => void,
  ctx: BuildContext,
): Promise<void> {
  // Echo the id back so the browser confirms which session it re-attached to.
  emit({ type: "session", sessionId });

  // eve's stream is durable and fully replayable: startIndex=0 rewinds to the
  // first recorded event and then continues live. So a reconnect that lands
  // *after* the show was finalised still replays the finalize result — the walk
  // below can't miss it — and a reconnect to a still-running build catches up
  // and follows it to completion.
  await attachAndWalk(
    `${agentBase}/eve/v1/session/${encodeURIComponent(sessionId)}/stream?startIndex=0`,
    oidcHeaders(oidcToken),
    signal,
    emit,
    ctx,
  );
}

// Attach to an eve session stream and translate it into wire lines. Shared by
// fresh builds and resumes — the only difference is the URL (a resume rewinds
// with startIndex=0). Emits status phases, finishes on a completed show, and
// throws on a terminal agent failure or a stream that ends without a show.
async function attachAndWalk(
  streamUrl: string,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
  emit: (line: WireLine) => void,
  ctx: BuildContext,
): Promise<void> {
  const streamRes = await fetch(streamUrl, {
    headers: { accept: "application/x-ndjson", ...authHeaders },
    signal,
  });
  if (!streamRes.ok || !streamRes.body) {
    throw new Error(
      `Agent stream failed: ${streamRes.status} ${await streamRes.text()}`,
    );
  }

  // Walk the stream. Translate each event into a generic build phase for the
  // feed, dedupe consecutive identical phases (so N track searches collapse
  // into one "Crate-digging…" line), and finish on a *completed* finalize_show
  // result.
  //
  // A failed finalize_show attempt does NOT end the walk: eve hands the tool
  // error back to the model, which can re-pick and call finalize_show again. We
  // remember the last failure reason and only report it if the turn actually
  // ends without a successful finalisation.
  let lastPhase: string | null = null;
  let lastFinalizeError: string | null = null;
  let toolCalls = 0;

  for await (const event of readNdjson(streamRes.body)) {
    const show = showFromEvent(event);
    if (show) {
      emit({ type: "show", show });
      return;
    }

    if (
      event.type === "action.result" &&
      TRACKED_TOOLS.has(event.data?.result?.toolName ?? "")
    ) {
      toolCalls++;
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
      if (toolCalls === 0) {
        logBuildEvent({
          event: "build_failed",
          outcome: "no_tools",
          actor: ctx.actor,
          userId: ctx.userId,
          brief: ctx.brief,
          toolCalls: 0,
        });
        throw new Error(OFF_TOPIC_STREAM_MESSAGE);
      }
      throw new Error(
        lastFinalizeError
          ? `The DJ couldn't finalise the show: ${lastFinalizeError}`
          : "The agent finished the turn without finalising a show.",
      );
    }
  }

  if (toolCalls === 0) {
    logBuildEvent({
      event: "build_failed",
      outcome: "no_tools",
      actor: ctx.actor,
      userId: ctx.userId,
      brief: ctx.brief,
      toolCalls: 0,
    });
    throw new Error(OFF_TOPIC_STREAM_MESSAGE);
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