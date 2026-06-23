import type { NextConfig } from "next";
import { withEve } from "eve/next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
};

// Mount the eve agent inside this Next.js app. The agent lives at ./agent
// (dj-app/agent), which is withEve's default location, so no `eveRoot` is
// needed. This collapses the old player↔agent split into one same-origin
// deployment: the browser only ever talks to this Next origin, and eve's
// routes are served at /eve/v1/* on the same host — no AGENT_URL / PLAYER_URL,
// no CORS. `npm run dev` boots the eve dev server alongside `next dev`.
export default withEve(nextConfig);
