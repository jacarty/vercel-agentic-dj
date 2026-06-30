import { defineEval } from "eve/evals";
import { matches, equals } from "eve/evals/expect";
import { loadYaml } from "eve/evals/loaders";
import {
  extractShow,
  ShowSchema,
  versionLeakCount,
  maxArtistRepeat,
  slotsInOrder,
  summariseShowForJudge,
  summariseIntros,
  deadUriCount,
  assertSpotifyUriCheckAvailable,
} from "./show";

type Brief = {
  task: string;
  brief: string;
  count: number;
  maxPerArtist?: number;
};

const EDGE_MAX_COUNT = 20;

// Fixtures are ESM-loadable at module top level; one eval is generated per row.
const doc = (await loadYaml("evals/data/briefs.yaml")) as { briefs: Brief[] };

export default doc.briefs.map((row) =>
  defineEval({
    description: row.task,
    ...(row.count >= EDGE_MAX_COUNT ? { timeoutMs: 300_000 } : {}),
    async test(t) {
      const turn = await t.send(
        `${row.brief}\n\nProgramme exactly ${row.count} tracks.`,
      );
      turn.expectOk();

      // ── Run-level ──
      t.completed();
      t.calledTool("search_tracks");
      t.calledTool("finalize_show", { isError: false });
      t.noFailedActions().soft();
      t.loadedSkill("build_energy_arc").soft();
      t.loadedSkill("write_dj_patter").soft();
      t.maxToolCalls(row.count * 5).soft();

      const show = extractShow(turn.toolCalls);

      // ── Deterministic gates (free to grade) ──
      t.check(show, matches(ShowSchema));
      t.check(show.slots.length, equals(row.count));
      t.check(slotsInOrder(show), equals(true));
      t.check(versionLeakCount(show), equals(0));

      const artistOk = maxArtistRepeat(show) <= (row.maxPerArtist ?? 2);
      t.check(artistOk, equals(true));

      const dead = await deadUriCount(show);
      assertSpotifyUriCheckAvailable(dead);
      if (dead !== null) t.check(dead, equals(0));

      // ── LLM-as-judge (soft, tracked; gated only under --strict) ──
      t.judge.autoevals
        .closedQA(
          "The tracklist matches the mood, genre, era and occasion described in the request, and forms a coherent set rather than loose keyword matches.",
          { on: summariseShowForJudge(row.brief, show) },
        )
        .atLeast(0.7);

      t.judge.autoevals
        .closedQA(
          "Each DJ intro is written in the show's stated persona, reads as plausibly about its track, and invents no specific unverifiable facts (chart positions, dates, quotes).",
          { on: summariseIntros(show) },
        )
        .atLeast(0.6);
    },
  }),
);
