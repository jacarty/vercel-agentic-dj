"use client";

import { useEffect, useRef, useState } from "react";
import type { Show } from "@/lib/show";
import { getAccessToken, login } from "@/lib/spotify-auth";

type Props = {
  onShow: (show: Show) => void;
  // Whether a Spotify user is connected. A valid token is required to build at
  // all (the route gates on it) and to use the exclusion toggle, so the toggle
  // only appears when there's a token to send.
  connected: boolean;
};

// Mirror of the route's wire protocol. Kept inline rather than shared, to keep
// the player and the route loosely coupled (the route owns the contract).
type WireLine =
  | { type: "session"; sessionId: string }
  | { type: "status"; phase: string }
  | { type: "show"; show: Show }
  | { type: "error"; message: string };

const DEFAULT_COUNT = 9;
const MIN_COUNT = 4;
const MAX_COUNT = 15;

// In-flight build marker. The route emits the eve session id as the first wire
// line; we stash it here so a dropped stream — a timed-out function, a flaky
// connection, or a full page reload — can re-attach to the same durable build
// instead of starting a new one. Cleared on any terminal outcome.
const ACTIVE_BUILD_KEY = "dj:activeBuild";
// How many times a single build will silently re-attach before giving up.
const MAX_RECONNECTS = 3;
// Small settle delay before a reconnect, so a transient blip isn't hammered.
const RECONNECT_DELAY_MS = 800;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function ShowBuilder({ onShow, connected }: Props) {
  const [brief, setBrief] = useState("");
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [excludeKnown, setExcludeKnown] = useState(false);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const [feed, setFeed] = useState<string[]>([]);

  // The session id of the build currently streaming, if any. A ref (not state)
  // because the stream walk reads and writes it without needing a re-render.
  const sessionIdRef = useRef<string | null>(null);
  // Guards the resume-on-mount effect so it fires at most once.
  const mountResumedRef = useRef(false);
  // Client-only gate: keeps SSR and the first client paint identical so
  // sessionStorage resume and form state can't cause hydration mismatches.
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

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
    userToken: string,
  ): Promise<void> {
    // Each attach rebuilds the feed: a resume rewinds the stream to the start,
    // so the replayed phases reconstruct the same list rather than duplicating.
    setFeed([]);

    let res: Response;
    try {
      res = await fetch("/api/show", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Sent on every build and resume: the route gates on it, and (on a
          // fresh build with exclusion on) forwards it to the agent.
          "x-spotify-user-token": userToken,
        },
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
      setError(data.error ?? `Request failed (${res.status}).`);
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
        } else if (line.type === "show") {
          sawTerminal = true;
          clearActive();
          onShow(line.show);
          setStatus("idle");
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
    userToken: string,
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

  async function generate() {
    if (brief.trim() === "" || status === "loading") return;
    setStatus("loading");
    setError(null);
    setNeedsReconnect(false);
    setFeed([]);
    clearActive();

    // A valid Spotify token is required on every build — the route gates on it
    // (only allowlisted users hold one). Grab it up front; if we can't, prompt
    // the listener to connect rather than letting the route 401.
    let userToken: string | null = null;
    try {
      userToken = connected ? await getAccessToken() : null;
    } catch {
      userToken = null;
    }
    if (!userToken) {
      setError("Connect Spotify to build a show.");
      setNeedsReconnect(true);
      setStatus("error");
      return;
    }

    // When excluding known music, probe the library scope so a token minted
    // before user-library-read was added surfaces as a reconnect prompt rather
    // than silently failing open inside the agent. We no longer fetch the
    // library here — the agent checks membership on demand via the token, so
    // this scales to any library size.
    if (excludeKnown) {
      try {
        const probe = await fetch(
          "https://api.spotify.com/v1/me/tracks?limit=1",
          { headers: { authorization: `Bearer ${userToken}` } },
        );
        if (probe.status === 403) {
          setError("Reconnect Spotify to grant library access for this option.");
          setNeedsReconnect(true);
          setStatus("error");
          return;
        }
      } catch {
        // Network hiccup on the probe — fall through; the agent's check is
        // fail-open, so at worst nothing is excluded this run.
      }
    }

    // The route forwards `brief` to the agent verbatim as the user message, and
    // the agent's instructions already honour a track count the brief implies,
    // so the count rides in as an appended directive — no new request field.
    const briefWithCount = `${brief.trim()}\n\nProgramme exactly ${count} tracks.`;

    await runStream({ brief: briefWithCount, excludeKnown }, 0, userToken);
  }

  // Resume an in-flight build after a reload or navigation back: if a session
  // id is still parked in sessionStorage and Spotify is connected, re-attach to
  // it. Fires at most once (guarded), and only once a token is available.
  useEffect(() => {
    if (!hydrated || mountResumedRef.current || !connected || status === "loading")
      return;
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem(ACTIVE_BUILD_KEY);
    } catch {
      stored = null;
    }
    if (!stored) return;

    mountResumedRef.current = true;
    sessionIdRef.current = stored;
    setStatus("loading");
    setError(null);
    void (async () => {
      let userToken: string | null = null;
      try {
        userToken = await getAccessToken();
      } catch {
        userToken = null;
      }
      if (!userToken) {
        // Can't resume without a token; leave the marker so a later connect can.
        setStatus("idle");
        return;
      }
      await runStream({ resumeSessionId: stored }, 0, userToken);
    })();
    // runStream/getAccessToken are stable for our purposes; we intentionally key
    // this only off `connected` so it runs when a token first becomes available.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, connected]);

  return (
    <section className="flex w-full max-w-xl flex-col gap-4 rounded-card-lg border border-border bg-card p-5">
      <div className="flex flex-col gap-3">
        <label htmlFor="brief" className="eyebrow">
          Show brief
        </label>
        <textarea
          id="brief"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="e.g. Late-night drive through neon-lit Tokyo — moody synthwave, building energy"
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

        {connected && (
          <label className="flex items-center gap-2 text-sm text-fg-secondary">
            <input
              type="checkbox"
              checked={excludeKnown}
              onChange={(e) => setExcludeKnown(e.target.checked)}
              className="accent-[var(--mint)]"
            />
            Exclude my Liked Songs &amp; top tracks
          </label>
        )}

        <button
          onClick={needsReconnect ? () => login() : generate}
          disabled={
            !hydrated || status === "loading" || brief.trim() === ""
          }
          suppressHydrationWarning
          className="self-start rounded-card bg-mint px-5 py-2 font-semibold text-on-mint transition-colors hover:bg-mint-hover disabled:opacity-40"
        >
          {status === "loading"
            ? "Building show…"
            : needsReconnect
              ? connected
                ? "Reconnect Spotify"
                : "Connect Spotify"
              : "Generate show"}
        </button>
      </div>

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
