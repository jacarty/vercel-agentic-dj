import { defineEval } from "eve/evals";
import { matches, equals } from "eve/evals/expect";
import {
  assertEvalSpotifyUserTokenAvailable,
  evalSpotifyRotationNotice,
  evalSpotifyTokenSkipReason,
  resolveEvalSpotifyUserToken,
} from "../lib/eval-spotify-user-token";
import {
  confirmLibraryUris,
  fetchTasteSample,
  formatExcludeKnownBrief,
} from "../lib/exclude-known-brief";
import {
  extractShow,
  ShowSchema,
  versionLeakCount,
  slotsInOrder,
  excludedUrisFromSearchCalls,
  showUsesAnyUri,
  deadUriCount,
  assertSpotifyUriCheckAvailable,
} from "./show";

const USER_TOKEN_HEADER = "x-spotify-user-token";
const COUNT = 7;

export default defineEval({
  description:
    "Library exclusion: with a user token, the show must not include tracks flagged excluded in search.",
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
    const libraryAnchors = await confirmLibraryUris(
      userToken,
      taste.anchors.map((a) => a.uri),
    );
    if (libraryAnchors.size === 0) {
      throw new Error(
        "Library exclusion eval needs anchor tracks from your taste sample to be in Liked Songs / top tracks — none matched",
      );
    }

    const message = formatExcludeKnownBrief(taste, COUNT);
    t.log(`brief grounded in: ${taste.artists.join(", ")}`);
    t.log(
      `library anchors: ${taste.anchors.map((a) => `${a.artist} — ${a.name}`).join("; ")}`,
    );

    const turn = await t.send({
      message,
      headers: { [USER_TOKEN_HEADER]: userToken },
    });
    turn.expectOk();

    t.completed();
    t.calledTool("search_tracks");
    t.calledTool("finalize_show", { isError: false });

    const excluded = excludedUrisFromSearchCalls(turn.toolCalls);
    if (excluded.size === 0) {
      throw new Error(
        "No search_tracks candidates were flagged excluded — the user token may not have " +
          "reached the agent session (check x-spotify-user-token on session create), or the " +
          "agent skipped the mandatory anchor-track searches",
      );
    }

    const show = extractShow(turn.toolCalls);
    t.check(show, matches(ShowSchema));
    t.check(show.slots.length, equals(COUNT));
    t.check(slotsInOrder(show), equals(true));
    t.check(versionLeakCount(show), equals(0));
    t.check(showUsesAnyUri(show, excluded), equals(false));

    const dead = await deadUriCount(show);
    assertSpotifyUriCheckAvailable(dead);
    if (dead !== null) t.check(dead, equals(0));
  },
});
