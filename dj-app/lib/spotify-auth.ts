// Browser-side Spotify Authorization Code + PKCE helpers.
// PKCE is for public clients, so there is no client secret here — the secret
// lives only in the agent (Client Credentials). This module runs in the browser.

const AUTH_URL = "https://accounts.spotify.com/authorize";
const TOKEN_URL = "https://accounts.spotify.com/api/token";

const CLIENT_ID = process.env.NEXT_PUBLIC_SPOTIFY_CLIENT_ID!;

// Scopes for the Web Playback SDK and playback control, playlist-modify-private
// for saving a show as a playlist (slice D), user-library-read +
// user-top-read for the "exclude what I already know" filter (slice E), and
// user-library-modify for saving the now-playing track to Liked Songs.
// Adding scopes means existing tokens lack them until the next login: the first
// call needing a new scope returns 403, which the relevant UI turns into a
// "reconnect" prompt that re-runs login() with this fuller scope set.
const SCOPES = [
  "streaming",
  "user-read-email",
  "user-read-private",
  "user-modify-playback-state",
  "user-read-playback-state",
  "playlist-modify-private",
  "user-library-read",
  "user-library-modify",
  "user-top-read",
].join(" ");

const VERIFIER_KEY = "spotify_pkce_verifier";
const TOKEN_KEY = "spotify_token";

export type StoredToken = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
};

// Derive the redirect URI from the current origin, so it's correct on
// 127.0.0.1 in dev and on the Vercel domain in prod with nothing to configure.
// Spotify requires an EXACT match, so every origin the app runs on must be
// registered in the dashboard: http://127.0.0.1:3000/callback and
// https://<your-domain>/callback. Browser-only — callers run in the browser,
// where window.location is always defined.
function redirectUri(): string {
  return `${window.location.origin}/callback`;
}

// --- PKCE primitives ---

function randomString(length: number): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (v) => chars[v % chars.length]).join("");
}

async function sha256(input: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
}

function base64url(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// --- Public API ---

/** Build a PKCE challenge, stash the verifier, and redirect to Spotify. */
export async function login(): Promise<void> {
  const verifier = randomString(64);
  const challenge = base64url(await sha256(verifier));
  localStorage.setItem(VERIFIER_KEY, verifier);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(),
    scope: SCOPES,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  window.location.assign(`${AUTH_URL}?${params}`);
}

/** On the callback page: swap the authorization code for tokens and store them. */
export async function handleCallback(code: string): Promise<void> {
  const verifier = localStorage.getItem(VERIFIER_KEY);
  if (!verifier) throw new Error("Missing PKCE verifier — restart the login.");

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(),
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }),
  });
  if (!res.ok) {
    throw new Error(`Token exchange failed: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  storeToken(data);
  localStorage.removeItem(VERIFIER_KEY);
}

function storeToken(data: {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}): void {
  const token: StoredToken = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(token));
}

export function getStoredToken(): StoredToken | null {
  const raw = localStorage.getItem(TOKEN_KEY);
  return raw ? (JSON.parse(raw) as StoredToken) : null;
}

export function logout(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/** Return a valid access token, transparently refreshing an expired one. */
export async function getAccessToken(): Promise<string | null> {
  const token = getStoredToken();
  if (!token) return null;
  if (Date.now() < token.expiresAt - 60_000) return token.accessToken;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: CLIENT_ID,
    }),
  });
  if (!res.ok) {
    logout();
    return null;
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };
  // Spotify may or may not return a new refresh token; keep the old one if not.
  storeToken({
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? token.refreshToken,
    expires_in: data.expires_in,
  });
  return data.access_token;
}