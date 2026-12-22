"use client";

import { useEffect, useState } from "react";
import { login, logout, getAccessToken } from "@/lib/spotify-auth";
import {
  clearPersistedShow,
  loadPersistedShow,
  persistShow,
} from "@/lib/show-persistence";
import { useHydrated } from "@/lib/use-hydrated";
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
  // Client-only gate: restore the persisted show once, on the first render
  // after hydration, so SSR and first paint stay aligned.
  const hydrated = useHydrated();
  const [restoreChecked, setRestoreChecked] = useState(false);
  if (hydrated && !restoreChecked) {
    setRestoreChecked(true);
    const restored = loadPersistedShow();
    if (restored) setShow(restored);
  }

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
    persistShow(next);
  }

  return (
    <main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center gap-8 px-5 pb-16 pt-24">
      {/* Hero — mint monogram + Raleway wordmark, matching the brand. */}
      <header className="flex flex-col items-center gap-3 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-mint font-heading text-lg font-extrabold tracking-tight text-on-mint">
          DJ
        </div>
        <h1 className="font-heading text-3xl font-extrabold tracking-tight">
          Agentic Radio DJ
        </h1>
        <p className="max-w-md text-sm text-fg-secondary">
          Brief an AI DJ and it crate-digs a themed show with live commentary,
          played through Spotify.
        </p>
      </header>

      <ShowBuilder
        onShow={handleShow}
        connected={!loading && !!profile}
        hasShow={!!show}
      />

      {loading ? (
        <p className="text-fg-muted">Loading…</p>
      ) : profile ? (
        <div className="flex w-full flex-col items-center gap-6">
          <p className="text-sm text-fg-secondary">
            Connected as{" "}
            <strong className="font-semibold text-fg">
              {profile.display_name}
            </strong>
            {profile.product ? ` · ${profile.product}` : ""}
          </p>
          <WebPlayer show={show} onNowPlaying={setNowPlayingUri} />
          <button
            onClick={() => {
              clearPersistedShow();
              logout();
              location.reload();
            }}
            className="rounded-card border border-border bg-card px-4 py-2 text-sm text-fg-secondary transition-colors hover:border-mint-dim hover:text-fg"
          >
            Disconnect
          </button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3">
          <button
            onClick={() => login()}
            className="rounded-card bg-mint px-5 py-2 font-semibold text-on-mint transition-colors hover:bg-mint-hover"
          >
            Connect Spotify
          </button>
          <p className="max-w-sm text-center text-xs text-fg-muted">
            Optional — connect to play in-browser, save as a playlist, and use
            Surprise me or Exclude.
          </p>
          {!profile && show && (
            <div className="mt-2 flex w-full flex-col items-center gap-2 rounded-card-lg border border-border bg-card p-4 text-center">
              <p className="text-sm text-fg-secondary">
                Connect Spotify to play this show in your browser.
              </p>
            </div>
          )}
        </div>
      )}

      {show && (
        <>
          {profile ? (
            <SavePlaylistButton
              key={show.slots.map((s) => s.trackUri).join("|")}
              show={show}
            />
          ) : (
            <div className="flex w-full flex-col items-center gap-2 rounded-card-lg border border-border bg-card p-4 text-center">
              <p className="text-sm text-fg-secondary">
                Connect Spotify to save this show as a playlist.
              </p>
              <button
                onClick={() => login()}
                className="rounded-card border border-border bg-bg-alt px-4 py-2 text-sm font-medium text-fg transition-colors hover:border-mint-dim"
              >
                Connect Spotify
              </button>
            </div>
          )}
          <ShowView show={show} activeUri={nowPlayingUri} />
        </>
      )}
    </main>
  );
}
