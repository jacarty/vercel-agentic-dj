"use client";

import { useEffect, useState } from "react";
import { getAccessToken, login } from "@/lib/spotify-auth";
import {
  isTrackSaved,
  LibraryModifyScopeError,
  removeTrackFromLibrary,
  saveTrackToLibrary,
} from "@/lib/spotify-likes";

type Props = { uri: string };

type State =
  | { kind: "checking" }
  | { kind: "idle" }
  | { kind: "saved" }
  | { kind: "saving" }
  | { kind: "removing" }
  | { kind: "error"; message: string; needsReconnect: boolean; liked?: boolean };

export default function LikeTrackButton({ uri }: Props) {
  const [state, setState] = useState<State>({ kind: "checking" });
  // Back to "checking" as soon as the track changes, before the effect below
  // has looked the new one up.
  const [checkedUri, setCheckedUri] = useState(uri);
  if (checkedUri !== uri) {
    setCheckedUri(uri);
    setState({ kind: "checking" });
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const token = await getAccessToken();
      if (!token || cancelled) {
        if (!cancelled) setState({ kind: "idle" });
        return;
      }
      try {
        const saved = await isTrackSaved(uri, token);
        if (!cancelled) setState({ kind: saved ? "saved" : "idle" });
      } catch {
        if (!cancelled) setState({ kind: "idle" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [uri]);

  async function toggle() {
    const removing =
      state.kind === "saved" ||
      (state.kind === "error" && state.liked === true);
    setState({ kind: removing ? "removing" : "saving" });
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
      if (removing) {
        await removeTrackFromLibrary(uri, token);
        setState({ kind: "idle" });
      } else {
        await saveTrackToLibrary(uri, token);
        setState({ kind: "saved" });
      }
    } catch (e) {
      if (e instanceof LibraryModifyScopeError) {
        setState({ kind: "error", message: e.message, needsReconnect: true });
      } else {
        setState({
          kind: "error",
          message: e instanceof Error ? e.message : String(e),
          needsReconnect: false,
          liked: removing,
        });
      }
    }
  }

  const reconnecting = state.kind === "error" && state.needsReconnect;
  const busy = state.kind === "saving" || state.kind === "removing";

  return (
    <div className="flex flex-col items-center gap-1">
      <button
        onClick={reconnecting ? () => login() : toggle}
        disabled={state.kind === "checking" || busy}
        className="rounded-card border border-border bg-bg-alt px-3 py-1.5 text-xs font-medium text-fg transition-colors hover:border-mint-dim disabled:opacity-40"
      >
        {state.kind === "checking"
          ? "Checking…"
          : state.kind === "saving"
            ? "Saving…"
            : state.kind === "removing"
              ? "Removing…"
              : state.kind === "saved" ||
                  (state.kind === "error" && state.liked)
                ? "♥ In Liked Songs"
                : reconnecting
                  ? "Reconnect to save"
                  : "♥ Save to Liked Songs"}
      </button>
      {state.kind === "error" && !reconnecting && (
        <p className="text-xs text-red-400">{state.message}</p>
      )}
    </div>
  );
}
