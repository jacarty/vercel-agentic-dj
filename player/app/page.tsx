"use client";

import { useEffect, useState } from "react";
import { login, logout, getAccessToken } from "@/lib/spotify-auth";
import WebPlayer from "@/components/WebPlayer";
import ShowBuilder from "@/components/ShowBuilder";
import ShowView from "@/components/ShowView";
import SavePlaylistButton from "@/components/SavePlaylistButton";
import type { Show } from "@/lib/show";

type Profile = {
  display_name: string;
  email?: string;
  product?: string; // "premium" | "free"
};

export default function Home() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  // The show and the currently-playing track URI live here so both the player
  // (which drives playback) and ShowView (which renders + highlights) see them.
  const [show, setShow] = useState<Show | null>(null);
  const [nowPlayingUri, setNowPlayingUri] = useState<string | null>(null);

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

  // Clear the highlight when a new show is generated so a previous show's
  // active slot doesn't linger; the player's poll repopulates it from whatever
  // is actually playing within a poll cycle.
  function handleShow(next: Show) {
    setShow(next);
    setNowPlayingUri(null);
  }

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
          <WebPlayer show={show} onNowPlaying={setNowPlayingUri} />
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

      {/* Building a show is independent of login; playing it needs Premium, and
          the exclusion toggle needs a connection to read the library. */}
      <ShowBuilder onShow={handleShow} connected={!!profile} />

      {show && (
        <>
          {/* Saving acts on the user's account, so it needs a connection. The
              key resets the button to idle whenever a new show is generated. */}
          {profile && (
            <SavePlaylistButton
              key={show.slots.map((s) => s.trackUri).join("|")}
              show={show}
            />
          )}
          <ShowView show={show} activeUri={nowPlayingUri} />
        </>
      )}
    </main>
  );
}
