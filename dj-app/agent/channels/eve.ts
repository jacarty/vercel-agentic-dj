import { eveChannel } from "eve/channels/eve";
import { localDev, vercelOidc, type AuthFn } from "eve/channels/auth";

// Header set by /api/show on the create-session call, only when the listener
// has toggled "exclude my Liked Songs" on. Carries their Spotify user token.
const USER_TOKEN_HEADER = "x-spotify-user-token";

// Lift the Spotify user token off the inbound request header onto the accepted
// caller's `attributes`. From there it rides the session's durable auth
// snapshot to `ctx.session.auth` inside search_tracks — never into the model's
// context, and with no external store. Auth *acceptance* stays entirely with
// the wrapped authenticator; this decorator only enriches the context it
// returns, so wrapping it changes who-is-let-in by nothing.
function withSpotifyToken(base: AuthFn<Request>): AuthFn<Request> {
  return async (request) => {
    const ctx = await base(request);
    if (!ctx) return ctx; // base skipped (null) — fall through to the next entry
    const token = request.headers.get(USER_TOKEN_HEADER);
    if (!token) return ctx;
    return {
      ...ctx,
      attributes: { ...(ctx.attributes ?? {}), spotifyUserToken: token },
    };
  };
}

// Auth policy is unchanged in substance from eve's default — loopback in dev,
// Vercel OIDC for internal/runtime callers — so this file only adds the token
// pass-through. Slice D swaps the allowlist in here; wrapping the real
// authenticator with withSpotifyToken keeps the token flowing then too.
export default eveChannel({
  auth: [withSpotifyToken(localDev()), withSpotifyToken(vercelOidc())],
});
