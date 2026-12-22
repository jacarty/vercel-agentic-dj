import { defineEval } from "eve/evals";
import { matches, equals } from "eve/evals/expect";
import { formatSurpriseBrief } from "../lib/surprise-brief";
import {
  extractShow,
  ShowSchema,
  versionLeakCount,
  slotsInOrder,
  seedUriOccurrences,
  deadUriCount,
  assertSpotifyUriCheckAvailable,
} from "./show";

// Fixed seed — a stable, playable track used in prior eval runs (Tycho — Awake).
const SEED = {
  uri: "spotify:track:5MhMXTuVODDF234VDvSxQx",
  name: "Awake",
  artist: "Tycho",
} as const;

const COUNT = 8;

export default defineEval({
  description:
    "Seeded surprise-me brief: the anchor URI appears exactly once in a valid show.",
  async test(t) {
    const turn = await t.send(formatSurpriseBrief(SEED, COUNT));
    turn.expectOk();

    t.succeeded();
    t.calledTool("search_tracks");
    t.calledTool("finalize_show", { status: "completed" });
    t.calledSkill("build_energy_arc").soft();

    const show = extractShow(turn.toolCalls);
    t.check(show, matches(ShowSchema));
    t.check(show.slots.length, equals(COUNT));
    t.check(slotsInOrder(show), equals(true));
    t.check(seedUriOccurrences(show, SEED.uri), equals(1));
    t.check(versionLeakCount(show), equals(0));

    const dead = await deadUriCount(show);
    assertSpotifyUriCheckAvailable(dead);
    if (dead !== null) t.check(dead, equals(0));
  },
});
