import { defineEvalConfig } from "eve/evals";
import { loadEnvLocal } from "../lib/load-env-local";

loadEnvLocal();

// Shared defaults for every eval under this directory.
export default defineEvalConfig({
  // LLM-as-judge model for t.judge.* assertions. Any Vercel AI Gateway model
  // string works — swap to whatever you prefer as the grader. It only ever
  // scores; it is never the agent under test.
  judge: { model: "openai/gpt-5.4-mini" },

  // A full build plans the energy arc, runs a Spotify search per track, and
  // writes the patter — well over a minute, and longer at high track counts.
  // 20-track builds need headroom; aligns with /api/show maxDuration=300.
  timeoutMs: 300_000,

  // Builds are heavy (model + Spotify); don't fan out too wide at once.
  maxConcurrency: 4,
});
