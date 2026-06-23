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

  const targetDeviceId = selectedDeviceId ?? sdkDeviceId;

  // 1. Spotify SDK — registers this browser as a playable Connect device so it
  //    appears in the picker. We don't read playback state from it (it only
  //    reports its own device); the poll below is the single source of truth.
  useEffect(() => {
    function init() {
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
        setSdkDeviceId(device_id);
        setStatus("Ready");
      });
      player.addListener("not_ready", () => setStatus("Browser device offline"));
      player.addListener("authentication_error", ({ message }) =>
        setStatus(`Auth error: ${message}`),
      );
      player.addListener("account_error", () =>
        setStatus("Account error — Spotify Premium is required"),
      );

      player.connect();
    }

    window.onSpotifyWebPlaybackSDKReady = init;
    if (window.Spotify) init();

    if (!document.getElementById("spotify-sdk")) {
      const script = document.createElement("script");
      script.id = "spotify-sdk";
      script.src = "https://sdk.scdn.co/spotify-player.js";
      script.async = true;
      document.body.appendChild(script);
    }

    return () => {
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

  async function playShow() {
    if (!show) return;
    const token = await getAccessToken();
    if (!token) return;
    await fetch(`${API}/me/player/play${targetQuery()}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ uris: show.slots.map((s) => s.trackUri) }),
    });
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
    <div className="flex w-full max-w-xl flex-col items-center gap-3">
      <p className="text-sm text-neutral-500">Player: {status}</p>

      <label className="flex items-center gap-2 text-sm">
        <span className="text-neutral-500">Device</span>
        <select
          value={selectedDeviceId ?? ""}
          onChange={(e) => {
            setSelectedDeviceId(e.target.value || null);
            setUserPicked(true);
          }}
          className="rounded border border-neutral-300 bg-transparent px-2 py-1"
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
          className="rounded bg-green-600 px-5 py-2 font-medium text-white disabled:opacity-40"
        >
          Play show
        </button>
        <button
          onClick={togglePlay}
          disabled={!playback}
          className="rounded bg-neutral-800 px-5 py-2 font-medium text-white disabled:opacity-40"
        >
          {playback?.isPlaying ? "Pause" : "Resume"}
        </button>
      </div>

      {restrictedActiveSelected && (
        <p className="max-w-md text-center text-xs text-amber-600">
          {playback!.deviceName}{" "}is a restricted device — Spotify won&apos;t let
          the web app control it directly. Pick this browser or another device
          to play the show (playback will move there), or transfer playback in
          the Spotify app first.
        </p>
      )}

      {playback && (
        <p className="text-sm">
          <span className="text-neutral-500">Now playing:</span>{" "}
          <strong>{playback.trackName}</strong>
          {playback.artist ? ` — ${playback.artist}` : ""}
          {playback.deviceName ? (
            <span className="text-neutral-500"> on {playback.deviceName}</span>
          ) : null}
        </p>
      )}

      {playback && (
        <div className="flex w-full items-center gap-2 text-xs text-neutral-500">
          <span className="tabular-nums">{fmtTime(playback.progressMs)}</span>
          <div className="h-1 flex-1 overflow-hidden rounded bg-neutral-200">
            <div
              className="h-full bg-green-600"
              style={{ width: `${progressPct(playback)}%` }}
            />
          </div>
          <span className="tabular-nums">{fmtTime(playback.durationMs)}</span>
        </div>
      )}

      {!show && (
        <p className="text-xs text-neutral-400">Generate a show to play it.</p>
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