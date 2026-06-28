"use client";

import { useEffect, useRef, useState } from "react";
import { getAccessToken } from "@/lib/spotify-auth";
import type { Show } from "@/lib/show";

type Props = {
  show: Show | null;
  onNowPlaying: (uri: string | null) => void;
};

type SpotifyDevice = {
  id: string | null;
  name: string;
  type: string;
  is_active: boolean;
};

type Playback = {
  uri: string;
  trackName: string;
  artist: string;
  isPlaying: boolean;
  progressMs: number;
  durationMs: number;
  deviceId: string | null;
  deviceName: string | null;
  deviceRestricted: boolean;
};

const POLL_MS = 2500; // how often we ask Spotify what's actually playing
const TICK_MS = 1000; // local progress-bar advance between polls

const API = "https://api.spotify.com/v1";

// Sentinel target for the active device when Spotify reports it with a null id
// (a restricted Connect/cast device, e.g. an "Office" speaker). It can't be
// addressed by device_id, so we target it by sending no device_id at all, which
// routes the command to whatever is currently active.
const ACTIVE_TARGET = "__active__";

export default function WebPlayer({ show, onNowPlaying }: Props) {
  const [status, setStatus] = useState("Loading player…");
  const [sdkDeviceId, setSdkDeviceId] = useState<string | null>(null);
  const [devices, setDevices] = useState<SpotifyDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [userPicked, setUserPicked] = useState(false);
  const [playback, setPlayback] = useState<Playback | null>(null);

  const sdkPlayerRef = useRef<Spotify.Player | null>(null);
  const onNowPlayingRef = useRef(onNowPlaying);
  const sdkDeviceIdRef = useRef(sdkDeviceId);
  const userPickedRef = useRef(userPicked);
  useEffect(() => {
    onNowPlayingRef.current = onNowPlaying;
  }, [onNowPlaying]);
  useEffect(() => {
    sdkDeviceIdRef.current = sdkDeviceId;
  }, [sdkDeviceId]);
  useEffect(() => {
    userPickedRef.current = userPicked;
  }, [userPicked]);
  const pollRef = useRef<() => void>(() => {});
  const sdkGenerationRef = useRef(0);

  const targetDeviceId = selectedDeviceId ?? sdkDeviceId;

  // 1. Spotify SDK — registers this browser as a playable Connect device so it
  //    appears in the picker. We don't read playback state from it (it only
  //    reports its own device); the poll below is the single source of truth.
  useEffect(() => {
    const generation = ++sdkGenerationRef.current;

    // #region agent log
    fetch("http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Debug-Session-Id": "45bf9d",
      },
      body: JSON.stringify({
        sessionId: "45bf9d",
        runId: "pre-fix",
        hypothesisId: "A",
        location: "WebPlayer.tsx:sdk-effect",
        message: "SDK effect mount",
        data: {
          hasSpotify: !!window.Spotify,
          hasScriptTag: !!document.getElementById("spotify-sdk"),
          ua: navigator.userAgent.slice(0, 80),
        },
        timestamp: Date.now(),
      }),
    }).catch(() => {});
    // #endregion

    function init() {
      if (generation !== sdkGenerationRef.current) return;

      // #region agent log
      fetch(
        "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Debug-Session-Id": "45bf9d",
          },
          body: JSON.stringify({
            sessionId: "45bf9d",
            runId: "pre-fix",
            hypothesisId: "A",
            location: "WebPlayer.tsx:init",
            message: "SDK init() called",
            data: {},
            timestamp: Date.now(),
          }),
        },
      ).catch(() => {});
      // #endregion

      const player = new Spotify.Player({
        name: "Agentic DJ",
        getOAuthToken: async (cb) => {
          const token = await getAccessToken();
          // #region agent log
          fetch(
            "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Debug-Session-Id": "45bf9d",
              },
              body: JSON.stringify({
                sessionId: "45bf9d",
                runId: "pre-fix",
                hypothesisId: "C",
                location: "WebPlayer.tsx:getOAuthToken",
                message: "SDK requested OAuth token",
                data: { hasToken: !!token },
                timestamp: Date.now(),
              }),
            },
          ).catch(() => {});
          // #endregion
          if (token) cb(token);
        },
        volume: 0.7,
      });
      sdkPlayerRef.current = player;

      player.addListener("ready", ({ device_id }) => {
        if (generation !== sdkGenerationRef.current) return;
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "D",
              location: "WebPlayer.tsx:ready",
              message: "SDK ready event",
              data: { device_id },
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
        setSdkDeviceId(device_id);
        setStatus("Ready");
      });
      player.addListener("not_ready", () => setStatus("Browser device offline"));
      player.addListener("authentication_error", ({ message }) => {
        if (generation !== sdkGenerationRef.current) return;
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "C",
              location: "WebPlayer.tsx:authentication_error",
              message: "SDK auth error",
              data: { message },
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
        setStatus(`Auth error: ${message}`);
      });
      player.addListener("account_error", () =>
        setStatus("Account error — Spotify Premium is required"),
      );
      // Fired when the browser can't host playback at all — almost always a
      // missing EME/Widevine CDM (the VS Code Simple Browser, or a browser with
      // DRM disabled). Surfaced so the player doesn't sit on "Loading player…".
      player.addListener("initialization_error", ({ message }) => {
        if (generation !== sdkGenerationRef.current) return;
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "D",
              location: "WebPlayer.tsx:initialization_error",
              message: "SDK initialization error",
              data: { message },
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
        setStatus(
          "This browser can't host Spotify playback (needs Widevine). Pick another device below, or open in Chrome, Edge, or Firefox.",
        );
      });
      player.addListener("playback_error", ({ message }) =>
        setStatus(`Playback error: ${message}`),
      );

      player.connect().then((ok) => {
        if (generation !== sdkGenerationRef.current) return;
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "D",
              location: "WebPlayer.tsx:connect",
              message: "SDK connect() resolved",
              data: { ok },
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
        if (!ok) {
          setStatus(
            "Player couldn't start — this browser may not support Spotify playback (needs Widevine/EME). Try Chrome or Edge.",
          );
        }
      });
    }

    window.onSpotifyWebPlaybackSDKReady = init;
    if (window.Spotify) init();

    if (!document.getElementById("spotify-sdk")) {
      const script = document.createElement("script");
      script.id = "spotify-sdk";
      script.src = "https://sdk.scdn.co/spotify-player.js";
      script.async = true;
      script.onload = () => {
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "A",
              location: "WebPlayer.tsx:script-onload",
              message: "Spotify SDK script loaded",
              data: { hasSpotify: !!window.Spotify },
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
      };
      script.onerror = () => {
        // #region agent log
        fetch(
          "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Debug-Session-Id": "45bf9d",
            },
            body: JSON.stringify({
              sessionId: "45bf9d",
              runId: "pre-fix",
              hypothesisId: "A",
              location: "WebPlayer.tsx:script-onerror",
              message: "Spotify SDK script failed to load",
              data: {},
              timestamp: Date.now(),
            }),
          },
        ).catch(() => {});
        // #endregion
        setStatus(
          "Couldn't load the Spotify player script — check for an ad/track blocker.",
        );
      };
      document.body.appendChild(script);
    }

    return () => {
      sdkGenerationRef.current += 1;
      // #region agent log
      fetch(
        "http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Debug-Session-Id": "45bf9d",
          },
          body: JSON.stringify({
            sessionId: "45bf9d",
            runId: "pre-fix",
            hypothesisId: "B",
            location: "WebPlayer.tsx:sdk-cleanup",
            message: "SDK effect cleanup — disconnecting player",
            data: {},
            timestamp: Date.now(),
          }),
        },
      ).catch(() => {});
      // #endregion
      sdkPlayerRef.current?.disconnect();
    };
  }, []);

  // 2. Poll the Web API for the device list and current playback. /me/player is
  //    authoritative for what's playing and where, including a device that the
  //    /devices list omits (restricted devices appear here with a null id).
  useEffect(() => {
    let cancelled = false;

    async function poll() {
      const token = await getAccessToken();
      if (!token || cancelled) return;
      const headers = { authorization: `Bearer ${token}` };

      try {
        const devRes = await fetch(`${API}/me/player/devices`, { headers });
        if (devRes.ok && !cancelled) {
          const { devices: list } = (await devRes.json()) as {
            devices: SpotifyDevice[];
          };
          setDevices(list);
          // When the browser SDK isn't available, auto-pick a Connect device so
          // Play show isn't blocked waiting for a local sdkDeviceId.
          if (!userPickedRef.current && !sdkDeviceIdRef.current && list.length > 0) {
            setSelectedDeviceId((prev) => {
              if (prev) return prev;
              const active = list.find((d) => d.id && d.is_active);
              const any = list.find((d) => d.id);
              return active?.id ?? any?.id ?? null;
            });
          }
        }

        const playRes = await fetch(`${API}/me/player`, { headers });
        if (cancelled) return;

        // 204 = nothing active on any device.
        if (playRes.status === 204 || !playRes.ok) {
          setPlayback(null);
          onNowPlayingRef.current(null);
          return;
        }

        const s = (await playRes.json()) as {
          is_playing: boolean;
          progress_ms: number | null;
          device: {
            id: string | null;
            name: string;
            is_restricted?: boolean;
          } | null;
          item: {
            uri: string;
            name: string;
            duration_ms: number;
            artists?: { name: string }[];
          } | null;
        };

        if (!s.item) {
          setPlayback(null);
          onNowPlayingRef.current(null);
          return;
        }

        setPlayback({
          uri: s.item.uri,
          trackName: s.item.name,
          artist: s.item.artists?.[0]?.name ?? "",
          isPlaying: s.is_playing,
          progressMs: s.progress_ms ?? 0,
          durationMs: s.item.duration_ms,
          deviceId: s.device?.id ?? null,
          deviceName: s.device?.name ?? null,
          deviceRestricted: s.device?.is_restricted ?? false,
        });
        onNowPlayingRef.current(s.item.uri);

        // Follow the active device until the user picks one explicitly. A
        // null-id active device (restricted) is represented by the sentinel.
        if (!userPickedRef.current) {
          let preferred: string | null = null;
          if (s.device?.id) preferred = s.device.id;
          else if (s.device) preferred = ACTIVE_TARGET;
          else preferred = sdkDeviceIdRef.current;
          if (preferred) setSelectedDeviceId(preferred);
        }
      } catch {
        // Transient (network/rate-limit); the next tick retries.
      }
    }

    pollRef.current = poll;
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // 3. Advance the progress bar locally each second while playing; every poll
  //    resyncs to the server's value so drift can't accumulate.
  useEffect(() => {
    const id = setInterval(() => {
      setPlayback((p) =>
        p && p.isPlaying
          ? { ...p, progressMs: Math.min(p.progressMs + TICK_MS, p.durationMs) }
          : p,
      );
    }, TICK_MS);
    return () => clearInterval(id);
  }, []);

  function refreshSoon() {
    setTimeout(() => pollRef.current(), 400);
  }

  // No device_id for the sentinel (or nothing selected) → command routes to the
  // currently active device, the only way to reach a null-id device.
  function targetQuery(): string {
    const sel = selectedDeviceId ?? sdkDeviceId;
    if (!sel || sel === ACTIVE_TARGET) return "";
    return `?device_id=${encodeURIComponent(sel)}`;
  }

  async function transferPlayback(token: string, deviceId: string) {
    await fetch(`${API}/me/player`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ device_ids: [deviceId], play: false }),
    });
  }

  async function playShow() {
    if (!show) return;
    const token = await getAccessToken();
    if (!token) return;
    const deviceId = selectedDeviceId ?? sdkDeviceId;
    const query = targetQuery();
    const uris = show.slots.map((s) => s.trackUri);
    let res = await fetch(`${API}/me/player/play${query}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ uris }),
    });
    // 404 usually means no active device — transfer first, then retry.
    if (
      res.status === 404 &&
      deviceId &&
      deviceId !== ACTIVE_TARGET
    ) {
      await transferPlayback(token, deviceId);
      res = await fetch(`${API}/me/player/play${query}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ uris }),
      });
    }
    // #region agent log
    fetch("http://127.0.0.1:7393/ingest/e94540e2-7fbb-4e2a-9bb0-f460047ce72c", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Debug-Session-Id": "45bf9d",
      },
      body: JSON.stringify({
        sessionId: "45bf9d",
        runId: "post-fix",
        hypothesisId: "E",
        location: "WebPlayer.tsx:playShow",
        message: "playShow API response",
        data: {
          status: res.status,
          ok: res.ok,
          targetDeviceId: deviceId,
          query,
          uriCount: uris.length,
        },
        timestamp: Date.now(),
      }),
    }).catch(() => {});
    // #endregion
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 120);
      setStatus(`Play failed (${res.status})${detail ? `: ${detail}` : ""}`);
      return;
    }
    if (sdkDeviceId) setStatus("Ready");
    refreshSoon();
  }

  async function togglePlay() {
    if (!playback) return;
    const token = await getAccessToken();
    if (!token) return;
    const action = playback.isPlaying ? "pause" : "play";
    await fetch(`${API}/me/player/${action}${targetQuery()}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}` },
    });
    refreshSoon();
  }

  // Real-id devices come from the /devices list. If the active device has a
  // real id the list happens to omit, fold it back in. A null-id active device
  // gets the sentinel option instead (rendered separately below).
  const deviceOptions: SpotifyDevice[] = [...devices];
  if (
    playback?.deviceId &&
    !deviceOptions.some((d) => d.id === playback.deviceId)
  ) {
    deviceOptions.unshift({
      id: playback.deviceId,
      name: playback.deviceName ?? "Active device",
      type: "",
      is_active: true,
    });
  }
  const showActiveSentinel = !!(
    playback &&
    !playback.deviceId &&
    playback.deviceName
  );
  const restrictedActiveSelected =
    selectedDeviceId === ACTIVE_TARGET && playback?.deviceRestricted;

  return (
    <div className="flex w-full max-w-xl flex-col items-center gap-3 rounded-card-lg border border-border bg-card p-5">
      <p className="text-sm text-fg-muted">Player: {status}</p>

      <label className="flex items-center gap-2 text-sm">
        <span className="text-fg-muted">Device</span>
        <select
          value={selectedDeviceId ?? ""}
          onChange={(e) => {
            setSelectedDeviceId(e.target.value || null);
            setUserPicked(true);
          }}
          className="rounded-card border border-border bg-bg-alt px-2 py-1 text-fg outline-none transition-colors focus:border-mint-dim"
        >
          {deviceOptions.length === 0 && !showActiveSentinel && (
            <option value="">No devices found</option>
          )}
          {showActiveSentinel && (
            <option value={ACTIVE_TARGET}>
              {playback!.deviceName} • active
              {playback!.deviceRestricted ? " (restricted)" : ""}
            </option>
          )}
          {deviceOptions.map((d) => (
            <option key={d.id ?? d.name} value={d.id ?? ""}>
              {d.name}
              {d.id === sdkDeviceId
                ? " (this browser)"
                : d.type
                  ? ` · ${d.type}`
                  : ""}
              {d.id === playback?.deviceId ? " • active" : ""}
            </option>
          ))}
        </select>
      </label>

      <div className="flex gap-3">
        <button
          onClick={playShow}
          disabled={!targetDeviceId || !show}
          className="rounded-card bg-mint px-5 py-2 font-semibold text-on-mint transition-colors hover:bg-mint-hover disabled:opacity-40"
        >
          Play show
        </button>
        <button
          onClick={togglePlay}
          disabled={!playback}
          className="rounded-card border border-border bg-bg-alt px-5 py-2 font-medium text-fg transition-colors hover:border-mint-dim disabled:opacity-40"
        >
          {playback?.isPlaying ? "Pause" : "Resume"}
        </button>
      </div>

      {restrictedActiveSelected && (
        <p className="max-w-md text-center text-xs text-amber-400">
          {playback!.deviceName}{" "}is a restricted device — Spotify won&apos;t let
          the web app control it directly. Pick this browser or another device
          to play the show (playback will move there), or transfer playback in
          the Spotify app first.
        </p>
      )}

      {playback && (
        <p className="text-sm text-fg">
          <span className="text-fg-muted">Now playing:</span>{" "}
          <strong className="font-semibold">{playback.trackName}</strong>
          {playback.artist ? ` — ${playback.artist}` : ""}
          {playback.deviceName ? (
            <span className="text-fg-muted"> on {playback.deviceName}</span>
          ) : null}
        </p>
      )}

      {playback && (
        <div className="flex w-full items-center gap-2 text-xs text-fg-muted">
          <span className="tabular-nums">{fmtTime(playback.progressMs)}</span>
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-bg-alt">
            <div
              className="h-full bg-mint"
              style={{ width: `${progressPct(playback)}%` }}
            />
          </div>
          <span className="tabular-nums">{fmtTime(playback.durationMs)}</span>
        </div>
      )}

      {!show && (
        <p className="text-xs text-fg-muted">Generate a show to play it.</p>
      )}
    </div>
  );
}

function fmtTime(ms: number): string {
  const total = Math.floor(ms / 1000);
  const mins = Math.floor(total / 60);
  return `${mins}:${String(total % 60).padStart(2, "0")}`;
}

function progressPct(p: Playback): number {
  return p.durationMs ? Math.min(100, (p.progressMs / p.durationMs) * 100) : 0;
}