import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const TOKEN_URL = "https://accounts.spotify.com/api/token";

/** Gitignored local cache — Spotify may rotate refresh tokens on every exchange. */
export const EVAL_SPOTIFY_TOKEN_CACHE = ".eval-spotify-token.json";

let lastRefreshFailure: string | null = null;
let lastRotationNotice: string | null = null;

type TokenCache = { refreshToken: string; updatedAt: string };

function cachePath(cwd = process.cwd()): string {
  return resolve(cwd, EVAL_SPOTIFY_TOKEN_CACHE);
}

function readTokenCache(cwd = process.cwd()): TokenCache | null {
  const path = cachePath(cwd);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as TokenCache;
    const refresh = data.refreshToken?.trim();
    return refresh ? { refreshToken: refresh, updatedAt: data.updatedAt } : null;
  } catch {
    return null;
  }
}

function writeTokenCache(refreshToken: string, cwd = process.cwd()): void {
  const payload: TokenCache = {
    refreshToken,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(cachePath(cwd), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/** Message when Spotify rotated the refresh token and the eval cache was updated. */
export function evalSpotifyRotationNotice(): string | null {
  return lastRotationNotice;
}

/** User access token for evals that need library exclusion (Liked Songs / top tracks). */
export async function resolveEvalSpotifyUserToken(): Promise<string | null> {
  lastRefreshFailure = null;
  lastRotationNotice = null;

  const direct = process.env.EVAL_SPOTIFY_USER_TOKEN?.trim();
  if (direct) return direct;

  const cached = readTokenCache();
  const refresh =
    cached?.refreshToken ?? process.env.EVAL_SPOTIFY_REFRESH_TOKEN?.trim();
  const clientId =
    process.env.SPOTIFY_CLIENT_ID?.trim() ||
    process.env.NEXT_PUBLIC_SPOTIFY_CLIENT_ID?.trim();
  if (!refresh || !clientId) return null;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
    }),
  });
  if (!res.ok) {
    try {
      const data = (await res.json()) as { error?: string; error_description?: string };
      lastRefreshFailure = data.error_description ?? data.error ?? String(res.status);
    } catch {
      lastRefreshFailure = String(res.status);
    }
    return null;
  }

  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
  };

  const nextRefresh = data.refresh_token?.trim();
  if (nextRefresh && nextRefresh !== refresh) {
    writeTokenCache(nextRefresh);
    lastRotationNotice =
      `Spotify rotated your eval refresh token — saved to ${EVAL_SPOTIFY_TOKEN_CACHE} ` +
      `(no need to update .env.local each run)`;
  } else if (nextRefresh && !cached) {
    writeTokenCache(nextRefresh);
  }

  return data.access_token?.trim() || null;
}

export function evalSpotifyUserTokenRequired(): boolean {
  return (
    process.env.CI === "true" || process.env.EVAL_REQUIRE_SPOTIFY_USER === "1"
  );
}

export function evalSpotifyTokenSkipReason(): string {
  const hasRefresh = Boolean(
    readTokenCache()?.refreshToken || process.env.EVAL_SPOTIFY_REFRESH_TOKEN?.trim(),
  );
  const hasDirect = Boolean(process.env.EVAL_SPOTIFY_USER_TOKEN?.trim());
  if (!hasRefresh && !hasDirect) {
    return (
      "skipped — set EVAL_SPOTIFY_REFRESH_TOKEN in dj-app/.env.local " +
      `(or export EVAL_SPOTIFY_USER_TOKEN); rotated tokens are cached in ${EVAL_SPOTIFY_TOKEN_CACHE}`
    );
  }
  if (hasRefresh && !process.env.SPOTIFY_CLIENT_ID?.trim() && !process.env.NEXT_PUBLIC_SPOTIFY_CLIENT_ID?.trim()) {
    return "skipped — EVAL_SPOTIFY_REFRESH_TOKEN set but SPOTIFY_CLIENT_ID is missing";
  }
  if (lastRefreshFailure?.toLowerCase().includes("revoked")) {
    return (
      "skipped — Spotify refresh token revoked; log in at http://127.0.0.1:3000, " +
      `copy refreshToken into EVAL_SPOTIFY_REFRESH_TOKEN (or delete ${EVAL_SPOTIFY_TOKEN_CACHE} and re-seed)`
    );
  }
  if (lastRefreshFailure) {
    return `skipped — Spotify token refresh failed (${lastRefreshFailure})`;
  }
  return "skipped — Spotify token refresh failed (check EVAL_SPOTIFY_REFRESH_TOKEN is the refreshToken from spotify_token, not the access token)";
}

export function assertEvalSpotifyUserTokenAvailable(token: string | null): void {
  if (token === null && evalSpotifyUserTokenRequired()) {
    throw new Error(
      "Library exclusion eval required (CI or EVAL_REQUIRE_SPOTIFY_USER=1) but EVAL_SPOTIFY_REFRESH_TOKEN / EVAL_SPOTIFY_USER_TOKEN are missing or refresh failed",
    );
  }
}

/** Test helper — read/write the on-disk eval token cache. */
export function readEvalSpotifyTokenCacheForTest(cwd: string): TokenCache | null {
  return readTokenCache(cwd);
}

export function writeEvalSpotifyTokenCacheForTest(
  refreshToken: string,
  cwd: string,
): void {
  writeTokenCache(refreshToken, cwd);
}
