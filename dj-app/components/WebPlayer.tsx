/// <reference types="spotify-web-playback-sdk" />
"use client";

import { useEffect, useRef, useState } from "react";
import { getAccessToken } from "@/lib/spotify-auth";
import type { Show } from "@/lib/show";
import LikeTrackButton from "@/components/LikeTrackButton";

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

    function init() {
      if (generation !== sdkGenerationRef.current) return;

      const player = new Spotify.Player({
        name: "Agentic DJ",
        getOAuthToken: async (cb) => {
          const token = await getAccessToken();
          if (token) cb(token);
        },
        volume: 0.7,
      });
      sdkPlayerRef.current = player;

      player.addListener("ready", ({ device_id }) => {
        if (generation !== sdkGenerationRef.current) return;
        // Follow the browser SDK device until the listener picks one
        // explicitly. After a remount the SDK registers a new device id;
        // without this, a stale selectedDeviceId from the device list causes
        // "Device not found" on play. Only for a new id: "ready" can fire
        // again for the same device, and that must not move the selection.
        if (!userPickedRef.current && device_id !== sdkDeviceIdRef.current) {
          setSelectedDeviceId(device_id);
        }
        setSdkDeviceId(device_id);
        setStatus("Ready");
      });
      player.addListener("not_ready", () => setStatus("Browser device offline"));
      player.addListener("authentication_error", ({ message }) => {
        if (generation !== sdkGenerationRef.current) return;
        setStatus(`Auth error: ${message}`);
      });
      player.addListener("account_error", () =>
        setStatus("Account error — Spotify Premium is required"),
      );
      // Fired when the browser can't host playback at all — almost always a
      // missing EME/Widevine CDM (the VS Code Simple Browser, or a browser with
      // DRM disabled). Surfaced so the player doesn't sit on "Loading player…".
      player.addListener("initialization_error", () => {
        if (generation !== sdkGenerationRef.current) return;
        setStatus(
          "This browser can't host Spotify playback (needs Widevine). Pick another device below, or open in Chrome, Edge, or Firefox.",
        );
      });
      player.addListener("playback_error", ({ message }) =>
        setStatus(`Playback error: ${message}`),
      );

      player.connect().then((ok) => {
        if (generation !== sdkGenerationRef.current) return;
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
      script.onerror = () =>
        setStatus(
          "Couldn't load the Spotify player script — check for an ad/track blocker.",
        );
      document.body.appendChild(script);
    }

    return () => {
      sdkGenerationRef.current += 1;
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
              if (prev && list.some((d) => d.id === prev)) return prev;
              const active = list.find((d) => d.id && d.is_active);
              const any = list.find((d) => d.id);
              return active?.id ?? any?.id ?? null;
            });
          } else if (
            !userPickedRef.current &&
            sdkDeviceIdRef.current &&
            list.length > 0
          ) {
            // Drop a stale selection that no longer appears in Spotify's list.
            setSelectedDeviceId((prev) => {
              if (prev === sdkDeviceIdRef.current) return prev;
              if (prev && list.some((d) => d.id === prev)) return prev;
              return sdkDeviceIdRef.current;
            });
          }
        }

        const playRes = await fetch(`${API}/me/player`, { headers });
        if (cancelled) return;

        // 204 = nothing active on any device.
        if (playRes.status === 204 || !playRes.ok) {
          setPlayback(null);
          onNowPlayingRef.current(null);
          if (!userPickedRef.current && sdkDeviceIdRef.current) {
            setSelectedDeviceId(sdkDeviceIdRef.current);
          }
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

  async function fetchDeviceList(token: string): Promise<SpotifyDevice[]> {
    const res = await fetch(`${API}/me/player/devices`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) return devices;
    const { devices: list } = (await res.json()) as {
      devices: SpotifyDevice[];
    };
    setDevices(list);
    return list;
  }

  function pickPlayDevice(
    list: SpotifyDevice[],
    preferred: string | null,
  ): string | null {
    if (
      preferred &&
      preferred !== ACTIVE_TARGET &&
      list.some((d) => d.id === preferred)
    ) {
      return preferred;
    }
    if (sdkDeviceId && list.some((d) => d.id === sdkDeviceId)) {
      return sdkDeviceId;
    }
    const active = list.find((d) => d.id && d.is_active);
    if (active?.id) return active.id;
    return list.find((d) => d.id)?.id ?? sdkDeviceId;
  }

  async function playOnDevice(
    token: string,
    deviceId: string | null,
    uris: string[],
  ): Promise<Response> {
    const query =
      deviceId && deviceId !== ACTIVE_TARGET
        ? `?device_id=${encodeURIComponent(deviceId)}`
        : "";
    return fetch(`${API}/me/player/play${query}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ uris }),
    });
  }

  async function playShow() {
    if (!show) return;
    const token = await getAccessToken();
    if (!token) return;
    const uris = show.slots.map((s) => s.trackUri);
    const list = await fetchDeviceList(token);
    let deviceId = pickPlayDevice(list, selectedDeviceId ?? sdkDeviceId);
    if (deviceId && deviceId !== (selectedDeviceId ?? sdkDeviceId)) {
      setSelectedDeviceId(deviceId);
    }

    let res = await playOnDevice(token, deviceId, uris);
    // 404 usually means the device id is stale — refresh the list and retry once.
    if (res.status === 404 && deviceId && deviceId !== ACTIVE_TARGET) {
      const fresh = await fetchDeviceList(token);
      deviceId = pickPlayDevice(fresh, sdkDeviceId);
      if (deviceId) {
        setSelectedDeviceId(deviceId);
        await transferPlayback(token, deviceId);
        res = await playOnDevice(token, deviceId, uris);
      }
    }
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

  function showTrackUris(): string[] {
    if (!show) return [];
    return [...show.slots]
      .sort((a, b) => a.position - b.position)
      .map((s) => s.trackUri);
  }

  async function skipTrack(delta: -1 | 1) {
    if (!playback) return;
    const token = await getAccessToken();
    if (!token) return;

    const uris = showTrackUris();
    const idx = uris.indexOf(playback.uri);

    if (uris.length > 0 && idx !== -1) {
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= uris.length) return;
      const res = await fetch(`${API}/me/player/play${targetQuery()}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ uris, offset: { position: nextIdx } }),
      });
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 120);
        setStatus(`Skip failed (${res.status})${detail ? `: ${detail}` : ""}`);
        return;
      }
    } else {
      const endpoint = delta === 1 ? "next" : "previous";
      await fetch(`${API}/me/player/${endpoint}${targetQuery()}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    }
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

  const showUris = showTrackUris();
  const showIndex =
    playback && showUris.length > 0 ? showUris.indexOf(playback.uri) : -1;
  const inShow = showIndex !== -1;
  const activeSlot =
    show && inShow && playback
      ? (show.slots.find((s) => s.trackUri === playback.uri) ?? null)
      : null;
  const canGoBack = !!playback && !!targetDeviceId && (inShow ? showIndex > 0 : true);
  const canGoForward =
    !!playback &&
    !!targetDeviceId &&
    (inShow ? showIndex < showUris.length - 1 : true);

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
            // Straight away, not on the next commit: the SDK's "ready" event
            // reads this and must not undo a pick made a moment before it.
            userPickedRef.current = true;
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

      <div className="flex flex-wrap items-center justify-center gap-3">
        <button
          onClick={() => skipTrack(-1)}
          disabled={!canGoBack}
          aria-label="Previous track"
          className="rounded-card border border-border bg-bg-alt px-4 py-2 font-medium text-fg transition-colors hover:border-mint-dim disabled:opacity-40"
        >
          Back
        </button>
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
        <button
          onClick={() => skipTrack(1)}
          disabled={!canGoForward}
          aria-label="Next track"
          className="rounded-card border border-border bg-bg-alt px-4 py-2 font-medium text-fg transition-colors hover:border-mint-dim disabled:opacity-40"
        >
          Forward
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

      {activeSlot && (
        <div className="w-full rounded-card border border-mint bg-mint-soft p-3 text-left">
          <p className="font-heading text-[0.7rem] font-semibold uppercase tracking-[0.175em] text-mint-dim">
            On air
          </p>
          <p className="mt-1 text-sm font-medium text-fg">
            {activeSlot.trackName}
            <span className="font-normal text-fg-muted">
              {" "}
              — {activeSlot.artist}
            </span>
          </p>
          <p className="mt-1 text-sm text-fg-secondary">{activeSlot.intro}</p>
        </div>
      )}

      {playback && !activeSlot && (
        <div className="flex flex-col items-center gap-2">
          <p className="text-sm text-fg">
            <span className="text-fg-muted">Now playing:</span>{" "}
            <strong className="font-semibold">{playback.trackName}</strong>
            {playback.artist ? ` — ${playback.artist}` : ""}
            {playback.deviceName ? (
              <span className="text-fg-muted"> on {playback.deviceName}</span>
            ) : null}
          </p>
          <LikeTrackButton uri={playback.uri} />
        </div>
      )}

      {playback && activeSlot && (
        <div className="flex flex-col items-center gap-2">
          {playback.deviceName ? (
            <p className="text-xs text-fg-muted">Playing on {playback.deviceName}</p>
          ) : null}
          <LikeTrackButton uri={playback.uri} />
        </div>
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
