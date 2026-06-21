"use client";

import { useEffect, useState } from "react";
import { login, logout, getAccessToken } from "@/lib/spotify-auth";
import WebPlayer from "@/components/WebPlayer";
import ShowBuilder from "@/components/ShowBuilder";

type Profile = {
  display_name: string;
  email?: string;
  product?: string; // "premium" | "free"
};

export default function Home() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Keep the whole flow on 127.0.0.1 so the PKCE verifier in localStorage
    // is visible to the callback. The dev server prints localhost by default.
    if (window.location.hostname === "localhost") {
      window.location.replace(
        window.location.href.replace("localhost", "127.0.0.1"),
      );
      return;
    }

    (async () => {
      const token = await getAccessToken();
      if (!token) {
        setLoading(false);
        return;
      }
      const res = await fetch("https://api.spotify.com/v1/me", {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) setProfile((await res.json()) as Profile);
      setLoading(false);
    })();
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 p-8">
      <h1 className="text-2xl font-semibold">Agentic DJ</h1>

      {loading ? (
        <p className="text-neutral-500">Loading…</p>
      ) : profile ? (
        <div className="flex flex-col items-center gap-6">
          <p>
            Connected as <strong>{profile.display_name}</strong>
            {profile.product ? ` (${profile.product})` : ""}
          </p>
          <WebPlayer />
          <button
            onClick={() => {
              logout();
              location.reload();
            }}
            className="rounded bg-neutral-800 px-4 py-2 text-white"
          >
            Disconnect
          </button>
        </div>
      ) : (
        <button
          onClick={() => login()}
          className="rounded bg-green-600 px-5 py-2 font-medium text-white"
        >
          Connect Spotify
        </button>
      )}

      {/* Slice 3: build and render a show. Independent of Spotify login —
          the agent does its own catalogue auth, and there's no playback yet. */}
      <ShowBuilder />
    </main>
  );
}
