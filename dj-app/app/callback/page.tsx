"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { handleCallback } from "@/lib/spotify-auth";

const subscribe = () => () => {};

// What the query string alone says went wrong, or null when it carries a code.
function queryError(search: string): string | null {
  const params = new URLSearchParams(search);
  return (
    params.get("error") ||
    (params.get("code") ? null : "No authorization code returned.")
  );
}

export default function Callback() {
  // Set only when exchanging the code fails; a bad query string is read
  // straight from the URL below.
  const [exchangeError, setExchangeError] = useState<string | null>(null);
  const ran = useRef(false);
  // Null on the server and during hydration, where there is no URL to read.
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => null,
  );
  const error =
    (search === null ? null : queryError(search)) ?? exchangeError;

  useEffect(() => {
    // React StrictMode runs effects twice in dev. The auth code and PKCE
    // verifier are single-use, so guard against the second invocation.
    if (ran.current) return;
    ran.current = true;

    if (queryError(window.location.search)) return;
    const code = new URLSearchParams(window.location.search).get("code");
    if (!code) return;

    handleCallback(code)
      .then(() => window.location.replace("/"))
      .catch((e: unknown) =>
        setExchangeError(e instanceof Error ? e.message : String(e)),
      );
  }, []);

  return (
    <main className="flex min-h-screen items-center justify-center p-8">
      {error ? (
        <p className="text-red-600">Login failed: {error}</p>
      ) : (
        <p className="text-neutral-500">Completing sign-in…</p>
      )}
    </main>
  );
}