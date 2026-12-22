"use client";

import { useEffect, useRef, useState } from "react";
import type { Show } from "@/lib/show";
import { getAccessToken, login } from "@/lib/spotify-auth";
import { CLASSIFIER_REJECT_MESSAGE } from "@/lib/show-messages";
import { useHydrated } from "@/lib/use-hydrated";

type Props = {
  onShow: (show: Show) => void;
  // True when a Spotify user is connected. Guests can still generate a show;
  // connect-only options prompt login when used without a token.
  connected: boolean;
  // When a show is already loaded, the builder starts collapsed so playback
  // and the tracklist sit closer together.
  hasShow?: boolean;
};

// Mirror of the route's wire protocol. Kept inline rather than shared, to keep
// the player and the route loosely coupled (the route owns the contract).
type WireLine =
  | { type: "session"; sessionId: string }
  | { type: "status"; phase: string }
  | { type: "seed"; name: string; artist: string }
  | { type: "show"; show: Show }
  | { type: "error"; message: string };

const DEFAULT_COUNT = 9;
const MIN_COUNT = 4;
const MAX_COUNT = 20;

// In-flight build marker. The route emits the eve session id as the first wire
// line; we stash it here so a dropped stream — a timed-out function, a flaky
// connection, or a full page reload — can re-attach to the same durable build
// instead of starting a new one. Cleared on any terminal outcome.
const ACTIVE_BUILD_KEY = "dj:activeBuild";
// How many times a single build will silently re-attach before giving up.
const MAX_RECONNECTS = 3;
// Small settle delay before a reconnect, so a transient blip isn't hammered.
const RECONNECT_DELAY_MS = 800;

function readActiveBuild(): string | null {
  try {
    return sessionStorage.getItem(ACTIVE_BUILD_KEY);
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function ShowBuilder({ onShow, connected, hasShow = false }: Props) {
  const [brief, setBrief] = useState("");
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [excludeKnown, setExcludeKnown] = useState(false);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const [feed, setFeed] = useState<string[]>([]);
  const [surpriseSeed, setSurpriseSeed] = useState<{
    name: string;
    artist: string;
  } | null>(null);
  const [expanded, setExpanded] = useState(!hasShow);

  // The session id of the build currently streaming, if any. A ref (not state)
  // because the stream walk reads and writes it without needing a re-render.
  const sessionIdRef = useRef<string | null>(null);
  // Guards the resume-on-mount effect so it fires at most once.
  const mountResumedRef = useRef(false);
  // Client-only gate: keeps SSR and the first client paint identical so
  // sessionStorage resume and form state can't cause hydration mismatches.
  const hydrated = useHydrated();

  // An in-flight build to re-attach to, looked up once, on the first render
  // after hydration. The effect further down does the re-attaching.
  const [resumeChecked, setResumeChecked] = useState(false);
  const [resumeId, setResumeId] = useState<string | null>(null);
  if (hydrated && !resumeChecked) {
    setResumeChecked(true);
    const stored = readActiveBuild();
    if (stored && status !== "loading") {
      setResumeId(stored);
      setStatus("loading");
      setError(null);
    }
  }

  // Opened when a build starts; closed once a show is there and nothing is
  // building. Applied only when an input changes, so the listener's own
  // toggling in between is kept.
  const [seen, setSeen] = useState({ hasShow, status });
  if (seen.hasShow !== hasShow || seen.status !== status) {
    setSeen({ hasShow, status });
    if (status === "loading") {
      if (seen.status !== status) setExpanded(true);
    } else if (hasShow) setExpanded(false);
  }

  function persistActive(id: string) {
    sessionIdRef.current = id;
    try {
      sessionStorage.setItem(ACTIVE_BUILD_KEY, id);
    } catch {
      // sessionStorage unavailable (private mode quirks) — in-memory ref still
      // covers same-page reconnects; only cross-reload resume is lost.
    }
  }

  function clearActive() {
    sessionIdRef.current = null;
    try {
      sessionStorage.removeItem(ACTIVE_BUILD_KEY);
    } catch {
      // ignore
    }
  }

  // Drive one attach to /api/show — either a fresh build or a resume of an
  // existing session — and translate the wire stream into UI state. Owns all
  // terminal transitions (idle on a show, error on failure) and silently
  // re-attaches when the stream drops without a terminal line. Never throws to
  // its caller; `attempt` is the reconnect counter.
  async function runStream(
    body: Record<string, unknown>,
    attempt: number,
    userToken: string | null,
  ): Promise<void> {
    // Each attach rebuilds the feed: a resume rewinds the stream to the start,
    // so the replayed phases reconstruct the same list rather than duplicating.
    setFeed([]);
    setSurpriseSeed(null);

    let res: Response;
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (userToken) {
        headers["x-spotify-user-token"] = userToken;
      }
      res = await fetch("/api/show", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch {
      // Couldn't even reach the route — treat as a drop and let the reconnect
      // logic decide whether to retry.
      return finishDropped(attempt, userToken);
    }

    // Pre-stream failures (bad brief, failed gate, rate limit) come back as JSON
    // with a 4xx status before any stream starts. A 401 means the token was
    // rejected; a 429 means the build limit was hit.
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 401) setNeedsReconnect(true);
      const message =
        res.status === 422
          ? CLASSIFIER_REJECT_MESSAGE
          : (data.error ?? `Request failed (${res.status}).`);
      setError(message);
      setStatus("error");
      clearActive();
      return;
    }
    if (!res.body) {
      setError("The server sent no response stream.");
      setStatus("error");
      clearActive();
      return;
    }

    let sawTerminal = false;
    try {
      for await (const line of readLines(res.body)) {
        if (line.type === "session") {
          persistActive(line.sessionId);
        } else if (line.type === "status") {
          setFeed((f) => [...f, line.phase]);
        } else if (line.type === "seed") {
          setSurpriseSeed({ name: line.name, artist: line.artist });
        } else if (line.type === "show") {
          sawTerminal = true;
          clearActive();
          onShow(line.show);
          setStatus("idle");
          setExpanded(false);
          return;
        } else if (line.type === "error") {
          sawTerminal = true;
          clearActive();
          setError(line.message);
          setStatus("error");
          return;
        }
      }
    } catch {
      // Reader threw mid-stream (network drop). Fall through to reconnect.
    }

    // The stream ended without a terminal line — the connection dropped between
    // events while the build is (likely) still running server-side. Re-attach.
    if (!sawTerminal) return finishDropped(attempt, userToken);
  }

  // Decide whether to re-attach to the in-flight session or give up.
  async function finishDropped(
    attempt: number,
    userToken: string | null,
  ): Promise<void> {
    if (sessionIdRef.current && attempt < MAX_RECONNECTS) {
      await sleep(RECONNECT_DELAY_MS);
      return runStream(
        { resumeSessionId: sessionIdRef.current },
        attempt + 1,
        userToken,
      );
    }
    setError("The connection dropped and the build couldn't be resumed.");
    setStatus("error");
    clearActive();
  }

  async function requireUserToken(): Promise<string | null> {
    if (!connected) return null;
    try {
      return await getAccessToken();
    } catch {
      return null;
    }
  }

  async function probeLibraryScope(
    userToken: string,
    context = "this option",
  ): Promise<boolean> {
    try {
      const probe = await fetch(
        "https://api.spotify.com/v1/me/tracks?limit=1",
        { headers: { authorization: `Bearer ${userToken}` } },
      );
      if (probe.status === 403) {
        setError(`Reconnect Spotify to grant library access for ${context}.`);
        setNeedsReconnect(true);
        setStatus("error");
        return false;
      }
    } catch {
      // Network hiccup — fall through.
    }
    return true;
  }

  async function generate() {
    if (brief.trim() === "" || status === "loading") return;

    if (excludeKnown && !connected) {
      login();
      return;
    }

    setStatus("loading");
    setError(null);
    setNeedsReconnect(false);
    setFeed([]);
    setSurpriseSeed(null);
    clearActive();

    let userToken: string | null = null;
    if (connected) {
      userToken = await requireUserToken();
      if (!userToken) {
        setError("Connect Spotify to use library features.");
        setNeedsReconnect(true);
        setStatus("error");
        return;
      }
      if (excludeKnown) {
        const ok = await probeLibraryScope(userToken);
        if (!ok) return;
      }
    }

    const briefWithCount = `${brief.trim()}\n\nProgramme exactly ${count} tracks.`;

    await runStream({ brief: briefWithCount, count, excludeKnown }, 0, userToken);
  }

  async function surpriseMe() {
    if (status === "loading") return;

    if (!connected) {
      login();
      return;
    }

    setStatus("loading");
    setError(null);
    setNeedsReconnect(false);
    setFeed([]);
    clearActive();

    const userToken = await requireUserToken();
    if (!userToken) {
      login();
      return;
    }

    const ok = await probeLibraryScope(userToken, "Surprise me");
    if (!ok) return;

    await runStream({ surpriseMe: true, count, excludeKnown }, 0, userToken);
  }

  // Resume an in-flight build after a reload or navigation back. Connected users
  // need a token; guests re-attach with session id only.
  useEffect(() => {
    if (!resumeId || mountResumedRef.current) return;
    mountResumedRef.current = true;
    sessionIdRef.current = resumeId;
    void (async () => {
      let userToken: string | null = null;
      if (connected) {
        try {
          userToken = await getAccessToken();
        } catch {
          userToken = null;
        }
        if (!userToken) {
          setStatus("idle");
          return;
        }
      }
      await runStream({ resumeSessionId: resumeId }, 0, userToken);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeId]);

  return (
    <details
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
      className="w-full max-w-xl rounded-card-lg border border-border bg-card"
    >
      <summary className="cursor-pointer list-none p-5 [&::-webkit-details-marker]:hidden">
        <div className="flex items-center justify-between gap-3">
          <span className="font-heading text-sm font-semibold text-fg">
            Generate a show
          </span>
          <span className="text-xs text-fg-muted">
            {status === "loading"
              ? "Building…"
              : expanded
                ? "Collapse"
                : "Expand"}
          </span>
        </div>
      </summary>

      <section className="flex flex-col gap-4 border-t border-border px-5 pb-5 pt-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-4 text-sm text-fg-secondary">
          <p>
            Give the DJ a brief, or click Surprise me to build a set around a
            random Liked Song.
          </p>
          <p>
            Combine &quot;Surprise Me&quot; with &quot;Exclude&quot; to find new tunes in the same vein
            — seeded from something you love, with the rest drawn from tracks
            you don&apos;t already know.
          </p>
          {!connected && (
            <p className="text-fg-muted">
              You can generate a show without connecting. Connect Spotify to
              play in-browser, save as a playlist, use Surprise me, or exclude
              tracks from your library.
            </p>
          )}
        </div>
        <label htmlFor="brief" className="eyebrow">
          Show brief
        </label>
        <textarea
          id="brief"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="Mood, genre, era, or occasion — not general questions"
          rows={3}
          className="resize-none rounded-card border border-border bg-bg-alt px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted focus:border-mint-dim"
        />

        <div className="flex items-center gap-2">
          <label htmlFor="count" className="text-sm font-medium text-fg">
            Tracks
          </label>
          <input
            id="count"
            type="number"
            min={MIN_COUNT}
            max={MAX_COUNT}
            value={count}
            onChange={(e) =>
              setCount(clamp(Number(e.target.value) || DEFAULT_COUNT))
            }
            className="w-16 rounded-card border border-border bg-bg-alt px-2 py-1 text-sm text-fg outline-none transition-colors focus:border-mint-dim"
          />
          <span className="text-xs text-fg-muted">
            {MIN_COUNT}–{MAX_COUNT}
          </span>
        </div>

        <label className="flex items-center gap-2 text-sm text-fg-secondary">
          <input
            type="checkbox"
            checked={excludeKnown}
            onChange={(e) => setExcludeKnown(e.target.checked)}
            className="accent-[var(--mint)]"
          />
          Exclude My Liked Songs &amp; Top Tracks
        </label>

        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={needsReconnect ? () => login() : generate}
            disabled={
              !hydrated || status === "loading" || brief.trim() === ""
            }
            suppressHydrationWarning
            className="rounded-card bg-mint px-5 py-2 font-semibold text-on-mint transition-colors hover:bg-mint-hover disabled:opacity-40"
          >
            {status === "loading"
              ? "Building show…"
              : needsReconnect
                ? connected
                  ? "Reconnect Spotify"
                  : "Connect Spotify"
                : "Generate show"}
          </button>
          <button
            onClick={needsReconnect ? () => login() : surpriseMe}
            disabled={!hydrated || status === "loading"}
            suppressHydrationWarning
            className="rounded-card border border-border bg-bg-alt px-5 py-2 font-medium text-fg transition-colors hover:border-mint-dim disabled:opacity-40"
          >
            Surprise me
          </button>
        </div>

        <p className="text-xs text-fg-muted">
          Go{" "}
          <a
            href="https://github.com/jacarty/vercel-agentic-dj"
            target="_blank"
            rel="noopener noreferrer"
            className="text-fg-secondary underline decoration-border underline-offset-2 transition-colors hover:text-mint hover:decoration-mint-dim"
          >
            here
          </a>{" "}
          to read more about the app or clone your own version.
        </p>
      </div>

      {surpriseSeed && (
        <p className="text-sm text-fg-secondary">
          Seed track:{" "}
          <strong className="font-semibold text-fg">{surpriseSeed.name}</strong>
          {surpriseSeed.artist ? ` — ${surpriseSeed.artist}` : ""}
        </p>
      )}

      {feed.length > 0 && (
        <ul className="flex flex-col gap-1.5 text-sm">
          {feed.map((phase, i) => {
            // The most recent line is "active" while we're still building —
            // it pulses so the longest phase (crate-digging) never looks frozen.
            const isActive = status === "loading" && i === feed.length - 1;
            return (
              <li key={i} className="flex items-center gap-2 text-fg-secondary">
                {isActive ? (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-mint" />
                ) : (
                  <span className="text-mint-dim" aria-hidden>
                    ✓
                  </span>
                )}
                <span>{phase}</span>
              </li>
            );
          })}
        </ul>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}
      </section>
    </details>
  );
}

function clamp(n: number): number {
  return Math.max(MIN_COUNT, Math.min(MAX_COUNT, Math.round(n)));
}

// Read an NDJSON response body and yield one parsed wire line per complete
// newline-terminated line. Same buffering idiom the route uses upstream:
// decode, split on "\n", carry partial lines across chunk boundaries, flush
// any unterminated tail at the end.
async function* readLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<WireLine> {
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
        const raw = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (raw) yield JSON.parse(raw) as WireLine;
      }
    }
    const tail = buffer.trim();
    if (tail) yield JSON.parse(tail) as WireLine;
  } finally {
    reader.releaseLock();
  }
}
