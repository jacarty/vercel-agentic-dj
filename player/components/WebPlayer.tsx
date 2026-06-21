"use client";

import { useEffect, useRef, useState } from "react";
import { getAccessToken } from "@/lib/spotify-auth";

// Hardcoded for slice 2: The Prodigy — Firestarter. The real show URIs arrive
// from the agent in slice 4.
const TEST_URI = "spotify:track:79CUrU5o2KAVDTNm4x3eGU";

export default function WebPlayer() {
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [status, setStatus] = useState("Loading player…");
  const playerRef = useRef<Spotify.Player | null>(null);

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
      playerRef.current = player;

      player.addListener("ready", ({ device_id }) => {
        setDeviceId(device_id);
        setStatus("Ready");
      });
      player.addListener("not_ready", () => setStatus("Device went offline"));
      player.addListener("authentication_error", ({ message }) =>
        setStatus(`Auth error: ${message}`),
      );
      player.addListener("account_error", () =>
        setStatus("Account error — Spotify Premium is required"),
      );
      player.addListener("player_state_changed", (state) => {
        if (!state) return;
        setCurrent(state.track_window.current_track?.name ?? null);
      });

      player.connect();
    }

    // The SDK invokes this global hook once its script has loaded.
    window.onSpotifyWebPlaybackSDKReady = init;
    // If the script is already present (e.g. a fast refresh), init now.
    if (window.Spotify) init();

    if (!document.getElementById("spotify-sdk")) {
      const script = document.createElement("script");
      script.id = "spotify-sdk";
      script.src = "https://sdk.scdn.co/spotify-player.js";
      script.async = true;
      document.body.appendChild(script);
    }

    return () => {
      playerRef.current?.disconnect();
    };
  }, []);

  async function playTest() {
    if (!deviceId) return;
    const token = await getAccessToken();
    if (!token) return;
    await fetch(
      `https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ uris: [TEST_URI] }),
      },
    );
  }

  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-sm text-neutral-500">Player: {status}</p>
      <button
        onClick={playTest}
        disabled={!deviceId}
        className="rounded bg-green-600 px-5 py-2 font-medium text-white disabled:opacity-40"
      >
        Play test track
      </button>
      {current && <p className="text-sm">Now playing: {current}</p>}
    </div>
  );
}
