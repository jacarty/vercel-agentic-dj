import { defineEval } from "eve/evals";
import { matches, equals } from "eve/evals/expect";
import {
  assertEvalSpotifyUserTokenAvailable,
  evalSpotifyRotationNotice,
  evalSpotifyTokenSkipReason,
  resolveEvalSpotifyUserToken,
} from "../lib/eval-spotify-user-token";
import { confirmLibraryUris, fetchTasteSample } from "../lib/exclude-known-brief";
import { formatSurpriseBrief } from "../lib/surprise-brief";
import {
  extractShow,
  ShowSchema,
  versionLeakCount,
  slotsInOrder,
  seedUriOccurrences,
  excludedUrisFromSearchCalls,
  showUsesAnyUri,
  deadUriCount,
  assertSpotifyUriCheckAvailable,
} from "./show";

const USER_TOKEN_HEADER = "x-spotify-user-token";
const COUNT = 8;

export default defineEval({
  description:
    "Surprise-me with excludeKnown: seeded anchor from library appears once; no other excluded tracks in the show.",
  tags: ["spotify-user"],
  async test(t) {
    const userToken = await resolveEvalSpotifyUserToken();
    assertEvalSpotifyUserTokenAvailable(userToken);
    if (!userToken) {
      t.log(evalSpotifyTokenSkipReason());
      return;
    }
    const rotation = evalSpotifyRotationNotice();
    if (rotation) t.log(rotation);

    const taste = await fetchTasteSample(userToken);
    const seed = taste.anchors[0];
    if (!seed) {
      throw new Error("Surprise exclude eval needs at least one taste anchor track");
    }

    const inLibrary = await confirmLibraryUris(userToken, [seed.uri]);
    if (!inLibrary.has(seed.uri)) {
      throw new Error(
        `Surprise exclude eval seed "${seed.name}" by ${seed.artist} is not in Liked Songs / top tracks`,
      );
    }

    t.log(`seed: ${seed.artist} — ${seed.name}`);

    const turn = await t.send({
      message: formatSurpriseBrief(seed, COUNT),
      headers: { [USER_TOKEN_HEADER]: userToken },
    });
    turn.expectOk();

    t.completed();
    t.calledTool("search_tracks");
    t.calledTool("finalize_show", { isError: false });
    t.loadedSkill("build_energy_arc").soft();

    const excluded = excludedUrisFromSearchCalls(turn.toolCalls);
    if (excluded.size === 0) {
      throw new Error(
        "No search_tracks candidates were flagged excluded — the user token may not have " +
          "reached the agent session, or the agent did not search the seed track",
      );
    }

    const show = extractShow(turn.toolCalls);
    t.check(show, matches(ShowSchema));
    t.check(show.slots.length, equals(COUNT));
    t.check(slotsInOrder(show), equals(true));
    t.check(seedUriOccurrences(show, seed.uri), equals(1));
    t.check(versionLeakCount(show), equals(0));

    const forbidden = new Set(excluded);
    forbidden.delete(seed.uri);
    t.check(showUsesAnyUri(show, forbidden), equals(false));

    const dead = await deadUriCount(show);
    assertSpotifyUriCheckAvailable(dead);
    if (dead !== null) t.check(dead, equals(0));
  },
});
