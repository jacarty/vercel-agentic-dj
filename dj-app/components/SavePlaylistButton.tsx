"use client";

import { useState } from "react";
import type { Show } from "@/lib/show";
import { getAccessToken, login } from "@/lib/spotify-auth";
import { createPlaylist, ScopeError } from "@/lib/spotify-playlist";

type Props = { show: Show };

type State =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; url: string }
  | { kind: "error"; message: string; needsReconnect: boolean };

// Self-contained: reads its own token and owns its own state, so the parent
// only has to decide whether to render it (i.e. is the user connected). Mount
// with a key tied to the show so a freshly generated show resets to idle.
export default function SavePlaylistButton({ show }: Props) {
  const [state, setState] = useState<State>({ kind: "idle" });

  async function save() {
    setState({ kind: "saving" });
    try {
      const token = await getAccessToken();
      if (!token) {
        setState({
          kind: "error",
          message: "Connect Spotify first.",
          needsReconnect: false,
        });
        return;
      }
      const { url } = await createPlaylist(show, token);
      setState({ kind: "saved", url });
    } catch (e) {
      if (e instanceof ScopeError) {
        setState({ kind: "error", message: e.message, needsReconnect: true });
      } else {
        setState({
          kind: "error",
          message: e instanceof Error ? e.message : String(e),
          needsReconnect: false,
        });
      }
    }
  }

  if (state.kind === "saved") {
    return (
      <a
        href={state.url}
        target="_blank"
        rel="noreferrer"
        className="self-start rounded-card border border-mint-dim px-4 py-2 text-sm font-medium text-mint-dim transition-colors hover:border-mint hover:text-mint"
      >
        Saved ✓ — open in Spotify
      </a>
    );
  }

  const reconnecting = state.kind === "error" && state.needsReconnect;

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        onClick={reconnecting ? () => login() : save}
        disabled={state.kind === "saving"}
        className="self-start rounded-card bg-mint px-4 py-2 text-sm font-semibold text-on-mint transition-colors hover:bg-mint-hover disabled:opacity-40"
      >
        {state.kind === "saving"
          ? "Saving…"
          : reconnecting
            ? "Reconnect Spotify to save"
            : "Save as Spotify playlist"}
      </button>
      {state.kind === "error" && (
        <p className="text-sm text-red-400">{state.message}</p>
      )}
    </div>
  );
}
