"use client";

import { useState } from "react";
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
  | { type: "status"; phase: string }
  | { type: "show"; show: Show }
  | { type: "error"; message: string };

const DEFAULT_COUNT = 9;
const MIN_COUNT = 4;
const MAX_COUNT = 15;

export default function ShowBuilder({ onShow, connected }: Props) {
  const [brief, setBrief] = useState("");
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [excludeKnown, setExcludeKnown] = useState(false);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const [feed, setFeed] = useState<string[]>([]);

  async function generate() {
    if (brief.trim() === "" || status === "loading") return;
    setStatus("loading");
    setError(null);
    setNeedsReconnect(false);
    setFeed([]);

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

    try {
      const res = await fetch("/api/show", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Sent on every build: the route gates on it, and forwards it to the
          // agent for the on-demand exclusion check only when excludeKnown.
          "x-spotify-user-token": userToken,
        },
        body: JSON.stringify({ brief: briefWithCount, excludeKnown }),
      });

      // Pre-stream failures (bad brief, failed gate) come back as a normal JSON
      // error with a 4xx status, before any stream starts. A 401 means the
      // token was rejected — offer a reconnect.
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (res.status === 401) setNeedsReconnect(true);
        throw new Error(data.error ?? `Request failed (${res.status}).`);
      }
      if (!res.body) throw new Error("The server sent no response stream.");

      // Read the NDJSON feed line by line as it arrives.
      let gotShow = false;
      for await (const line of readLines(res.body)) {
        if (line.type === "status") {
          setFeed((f) => [...f, line.phase]);
        } else if (line.type === "show") {
          gotShow = true;
          onShow(line.show);
          setStatus("idle");
        } else if (line.type === "error") {
          throw new Error(line.message);
        }
      }

      if (!gotShow) {
        throw new Error("The build ended before a show arrived.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    }
  }

  return (
    <section className="flex w-full max-w-xl flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="brief" className="text-sm font-medium">
          Show brief
        </label>
        <textarea
          id="brief"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="e.g. Late-night drive through neon-lit Tokyo — moody synthwave, building energy"
          rows={3}
          className="resize-none rounded border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-neutral-500"
        />

        <div className="flex items-center gap-2">
          <label htmlFor="count" className="text-sm font-medium">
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
            className="w-16 rounded border border-neutral-300 bg-transparent px-2 py-1 text-sm outline-none focus:border-neutral-500"
          />
          <span className="text-xs text-neutral-500">
            {MIN_COUNT}–{MAX_COUNT}
          </span>
        </div>

        {connected && (
          <label className="flex items-center gap-2 text-sm text-neutral-700">
            <input
              type="checkbox"
              checked={excludeKnown}
              onChange={(e) => setExcludeKnown(e.target.checked)}
            />
            Exclude my Liked Songs &amp; top tracks
          </label>
        )}

        <button
          onClick={needsReconnect ? () => login() : generate}
          disabled={status === "loading" || brief.trim() === ""}
          className="self-start rounded bg-green-600 px-5 py-2 font-medium text-white disabled:opacity-40"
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
              <li key={i} className="flex items-center gap-2 text-neutral-600">
                {isActive ? (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-green-600" />
                ) : (
                  <span className="text-green-600" aria-hidden>
                    ✓
                  </span>
                )}
                <span>{phase}</span>
              </li>
            );
          })}
        </ul>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}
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