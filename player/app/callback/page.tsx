"use client";

import { useEffect, useRef, useState } from "react";
import { handleCallback } from "@/lib/spotify-auth";

export default function Callback() {
  const [error, setError] = useState<string | null>(null);
  const ran = useRef(false);

  useEffect(() => {
    // React StrictMode runs effects twice in dev. The auth code and PKCE
    // verifier are single-use, so guard against the second invocation.
    if (ran.current) return;
    ran.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const authError = params.get("error");

    if (authError) {
      setError(authError);
      return;
    }
    if (!code) {
      setError("No authorization code returned.");
      return;
    }

    handleCallback(code)
      .then(() => window.location.replace("/"))
      .catch((e: unknown) =>
        setError(e instanceof Error ? e.message : String(e)),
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