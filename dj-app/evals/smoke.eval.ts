import { defineEval } from "eve/evals";
import { matches, equals } from "eve/evals/expect";
import {
  extractShow,
  ShowSchema,
  versionLeakCount,
  slotsInOrder,
  deadUriCount,
  assertSpotifyUriCheckAvailable,
} from "./show";

// Cheapest possible signal: one build, deterministic checks only, no judge.
// Good for running on every PR — if this fails, the agent is broken.
const COUNT = 6;

export default defineEval({
  description:
    "Structural smoke: a clear brief yields a valid, dupe-free show of the requested length.",
  async test(t) {
    const turn = await t.send(
      `Upbeat indie guitar pop for a sunny morning.\n\nProgramme exactly ${COUNT} tracks.`,
    );
    turn.expectOk();

    t.succeeded();
    t.calledTool("search_tracks");
    t.calledTool("finalize_show", { status: "completed" });

    const show = extractShow(turn.toolCalls);
    t.check(show, matches(ShowSchema));
    t.check(show.slots.length, equals(COUNT));
    t.check(slotsInOrder(show), equals(true));
    t.check(versionLeakCount(show), equals(0));

    const dead = await deadUriCount(show);
    assertSpotifyUriCheckAvailable(dead);
    if (dead !== null) t.check(dead, equals(0));
  },
});
